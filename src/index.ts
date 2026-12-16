import express from "express";
import cron from "node-cron";
import { ENV } from "./config/env.js";
import { getNearestWeatherForecast } from "./services/weather.js";
import { getOpenMeteoCurrentWeather } from "./services/openmeteo.js";
import type { OpenMeteoCurrentData } from "./types/openmeteo.js";
import { formatWeatherBroadcast, type AlertStatus } from "./utils/formatter.js";
import { writeSystemLog, saveWeatherHistory } from "./utils/logger.js";
import { saveWeatherHistoryToMongo } from "./services/weatherHistoryRepo.js";
import {
    getWhatsAppHealth,
    initWhatsAppClient,
    pingWhatsAppMongo,
    sendWeatherBroadcast,
} from "./services/whatsapp.js";

type JobTrigger = "startup" | "poll" | "routine";

let weatherJobRunning = false;
let lastBroadcastStatus: AlertStatus | null = null;
let lastBroadcastAt = 0;

// Cek apakah waktu Jakarta (WIB) berada di jam santai: 00:00 - 05:30 WIB
function isQuietHoursWIB(): boolean {
    const parts = new Intl.DateTimeFormat("en-GB", {
        timeZone: "Asia/Jakarta",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
    }).formatToParts(new Date());

    const hour = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
    const minute = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
    const totalMinutes = hour * 60 + minute;

    return totalMinutes >= 0 && totalMinutes <= 5 * 60 + 30;
}

// Aturan pengiriman pesan (jam santai hanya tembus saat WASPADA / SIAGA)
function shouldSendBroadcast(
    status: AlertStatus,
    trigger: JobTrigger,
): boolean {
    if (status === "DATA_TIDAK_TERSEDIA") {
        return false;
    }

    if (status === "WASPADA" || status === "SIAGA") {
        const isEscalated = lastBroadcastStatus !== status;
        const isSiagaReminderDue =
            status === "SIAGA" &&
            Date.now() - lastBroadcastAt >= 3 * 60 * 60 * 1000;

        return isEscalated || isSiagaReminderDue;
    }

    if (isQuietHoursWIB()) {
        return false;
    }

    return trigger === "routine" || trigger === "startup";
}

async function handleWeatherJob(trigger: JobTrigger): Promise<void> {
    if (weatherJobRunning) {
        writeSystemLog(
            "WARN",
            `Job cuaca (${trigger}) dilewati karena job sebelumnya masih berjalan.`,
        );
        return;
    }

    weatherJobRunning = true;
    writeSystemLog(
        "INFO",
        `Memulai penarikan data cuaca (trigger: ${trigger})...`,
    );
    console.log(
        `\n[${new Date().toISOString()}] Mengambil data cuaca (${trigger})...`,
    );

    try {
        const [bmkgData, openMeteoData] = await Promise.all([
            getNearestWeatherForecast(),
            getOpenMeteoCurrentWeather(),
        ]);

        if (!bmkgData.data && !openMeteoData.data) {
            writeSystemLog(
                "ERROR",
                `Gagal mengakses data BMKG (${bmkgData.error ?? "unknown"}) dan Open-Meteo (${openMeteoData.error ?? "unknown"}).`,
            );
        }

        const summary = formatWeatherBroadcast(bmkgData, openMeteoData);
        const openMeteoCurrent: OpenMeteoCurrentData | null = openMeteoData.data
            ? {
                  time:
                      openMeteoData.data.hourly.time[0] ??
                      new Date().toISOString(),
                  interval: 3600,
                  temperature_2m:
                      openMeteoData.data.hourly.temperature_2m[0] ?? null,
                  relative_humidity_2m:
                      openMeteoData.data.hourly.relative_humidity_2m[0] ?? null,
                  precipitation:
                      openMeteoData.data.hourly.precipitation[0] ?? null,
                  weather_code:
                      openMeteoData.data.hourly.weather_code[0] ?? null,
                  wind_speed_10m:
                      openMeteoData.data.hourly.wind_speed_10m[0] ?? null,
              }
            : null;

        saveWeatherHistory(bmkgData.data, openMeteoCurrent, summary);
        await saveWeatherHistoryToMongo(bmkgData, openMeteoData, summary);

        if (shouldSendBroadcast(summary.status, trigger)) {
            await sendWeatherBroadcast(summary);
            lastBroadcastStatus = summary.status;
            lastBroadcastAt = Date.now();
        } else {
            const reason = isQuietHoursWIB()
                ? "sedang jam santai (00:00-05:30 WIB) dan status tidak darurat"
                : `trigger "${trigger}" hanya mencatat riwayat tanpa siaran rutin`;
            console.log(
                `[Broadcast Ditahan] Status ${summary.status} — ${reason}.`,
            );
            writeSystemLog(
                "INFO",
                `Broadcast ditahan (${summary.status}): ${reason}.`,
            );
        }
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        writeSystemLog("ERROR", `Job cuaca mengalami kegagalan: ${message}`);
        console.error("[Weather Job Error]", error);
    } finally {
        weatherJobRunning = false;
    }
}

const app = express();
const PORT = process.env.PORT || 3000;

app.get("/", (_req, res) => {
    res.status(200).json({
        status: "OK",
        service: "Margo Lestari Weather Backend",
        quietHoursWIB: isQuietHoursWIB(),
        timestamp: new Date().toISOString(),
    });
});

app.get("/health/live", (_req, res) => {
    res.status(200).json({
        status: "alive",
        timestamp: new Date().toISOString(),
    });
});

app.get("/health/ready", async (_req, res) => {
    const whatsapp = getWhatsAppHealth();
    const mongo = await pingWhatsAppMongo();
    const ready = whatsapp.connected && mongo;
    res.status(ready ? 200 : 503).json({
        status: ready ? "ready" : "not-ready",
        whatsapp: whatsapp.connected ? "connected" : "disconnected",
        mongo: mongo ? "connected" : "disconnected",
        timestamp: new Date().toISOString(),
    });
});

app.listen(PORT, () => {
    console.log(`[HTTP Server] Aktif dan mendengarkan di port ${PORT}`);
});

initWhatsAppClient(() => {
    void handleWeatherJob("startup");
});

// 1. Polling berulang tiap 30 menit (simpan riwayat MongoDB + kirim HANYA jika darurat)
cron.schedule(
    ENV.POLL_CRON_SCHEDULE,
    () => {
        void handleWeatherJob("poll");
    },
    { timezone: "Asia/Jakarta" },
);

// 2. Siaran rutin 3x sehari (06:00, 12:00, 18:00 WIB)
cron.schedule(
    ENV.ROUTINE_CRON_SCHEDULE,
    () => {
        void handleWeatherJob("routine");
    },
    { timezone: "Asia/Jakarta" },
);
