import { MongoClient, type Collection } from 'mongodb';
import { ENV } from '../config/env.js';
import type { SourceResult, WeatherItem } from '../types/weather.js';
import type { OpenMeteoHourlyResponse } from '../types/openmeteo.js';
import { aggregateRainfall } from './openmeteo.js';
import type { WeatherSummary } from '../utils/formatter.js';
import { writeSystemLog } from '../utils/logger.js';

interface WeatherHistoryDocument {
  createdAt: Date;
  waktuPrediksi: string;
  status: WeatherSummary['status'];
  dataQuality: WeatherSummary['dataQuality'];
  bmkg: {
    status: SourceResult<WeatherItem>['status'];
    suhu: number | null;
    kelembapan: number | null;
    curahHujan: number | null;
    kondisi: string | null;
    kecepatanAngin: number | null;
    error?: string;
  };
  openMeteo: {
    status: SourceResult<OpenMeteoHourlyResponse>['status'];
    suhu: number | null;
    kelembapan: number | null;
    curahHujan1j: number | null;
    curahHujan3j: number | null;
    kodeCuaca: number | null;
    kecepatanAngin: number | null;
    error?: string;
  };
  pesanWhatsApp: string;
}

let historyClient: MongoClient | null = null;
let ttlIndexReady = false;

async function getHistoryCollection(): Promise<Collection<WeatherHistoryDocument>> {
  if (!ENV.MONGODB_URI) {
    throw new Error('MONGODB_URI belum disetel di environment variable');
  }

  if (!historyClient) {
    historyClient = new MongoClient(ENV.MONGODB_URI, {
      serverSelectionTimeoutMS: 15_000,
    });
    await historyClient.connect();
  }

  const db = historyClient.db('margo_lestari');
  const collection = db.collection<WeatherHistoryDocument>('weather_history');

  if (!ttlIndexReady) {
    const retentionDays = Number(process.env.HISTORY_RETENTION_DAYS ?? 30);
    const expireAfterSeconds = Math.max(1, retentionDays) * 24 * 60 * 60;
    try {
      await collection.createIndex({ createdAt: 1 }, { expireAfterSeconds });
    } catch (err) {
      writeSystemLog('WARN', `Indeks TTL weather_history dilewati: ${String(err)}`);
    }
    ttlIndexReady = true;
  }

  return collection;
}

export async function saveWeatherHistoryToMongo(
  bmkg: SourceResult<WeatherItem>,
  openMeteo: SourceResult<OpenMeteoHourlyResponse>,
  summary: WeatherSummary,
): Promise<void> {
  try {
    const collection = await getHistoryCollection();
    const rainWindow = openMeteo.data
      ? aggregateRainfall(openMeteo.data.hourly)
      : null;

    await collection.insertOne({
      createdAt: new Date(),
      waktuPrediksi:
        bmkg.data?.local_datetime ??
        openMeteo.data?.hourly.time[0] ??
        new Date().toISOString(),
      status: summary.status,
      dataQuality: summary.dataQuality,
      bmkg: {
        status: bmkg.status,
        suhu: bmkg.data?.t ?? null,
        kelembapan: bmkg.data?.hu ?? null,
        curahHujan: bmkg.data?.tp ?? null,
        kondisi: bmkg.data?.weather_desc ?? null,
        kecepatanAngin: bmkg.data?.ws ?? null,
        ...(bmkg.error ? { error: bmkg.error } : {}),
      },
      openMeteo: {
        status: openMeteo.status,
        suhu: openMeteo.data?.hourly.temperature_2m[0] ?? null,
        kelembapan: openMeteo.data?.hourly.relative_humidity_2m[0] ?? null,
        curahHujan1j: rainWindow?.rain1h ?? null,
        curahHujan3j: rainWindow?.rain3h ?? null,
        kodeCuaca: openMeteo.data?.hourly.weather_code[0] ?? null,
        kecepatanAngin: openMeteo.data?.hourly.wind_speed_10m[0] ?? null,
        ...(openMeteo.error ? { error: openMeteo.error } : {}),
      },
      pesanWhatsApp: summary.pesanWhatsApp,
    });

    writeSystemLog('INFO', `Riwayat cuaca disimpan ke MongoDB (${summary.status} | ${summary.dataQuality}).`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('[MongoDB History Error]', message);
    writeSystemLog('ERROR', `Gagal menyimpan riwayat cuaca ke MongoDB: ${message}`);
  }
}
