import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
} from '@whiskeysockets/baileys';
import qrcode from 'qrcode-terminal';
import pino from 'pino';
import { Boom } from '@hapi/boom';
import { ENV } from '../config/env.js';
import { useMongoAuthState } from './mongoAuth.js';
import { writeSystemLog } from '../utils/logger.js';
import type { WeatherSummary } from '../utils/formatter.js';

let sock: ReturnType<typeof makeWASocket> | null = null;
let isConnected = false;
let isInitialRunDone = false;
let initPromise: Promise<void> | null = null;
let reconnectTimer: NodeJS.Timeout | undefined;
let stableTimer: NodeJS.Timeout | undefined;
let reconnectAttempt = 0;
let mongoPing: (() => Promise<boolean>) | undefined;

async function initializeWhatsAppClient(onReady?: () => void): Promise<void> {
  try {
    writeSystemLog('INFO', 'Menghubungkan ke MongoDB Atlas untuk memuat sesi Baileys...');
    const { state, saveCreds, ping } = await useMongoAuthState(ENV.MONGODB_URI);
    mongoPing = ping;

    const { version, isLatest } = await fetchLatestBaileysVersion();
    console.log(`[WhatsApp] Menggunakan versi WA Web v${version.join('.')} (latest: ${isLatest})`);

    sock = makeWASocket({
      version,
      auth: state,
      logger: pino({ level: 'silent' }),
      printQRInTerminal: false,
      browser: ['Margo Lestari Bot', 'Chrome', '120.0.0'],
    });

    sock.ev.on('creds.update', () => {
      void saveCreds().catch((error: unknown) => {
        writeSystemLog('ERROR', `Gagal menyimpan kredensial Baileys: ${String(error)}`);
      });
    });

    sock.ev.on('connection.update', (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        console.log('\n[WhatsApp] Sesi MongoDB belum ada. Pindai QR Code berikut:');
        qrcode.generate(qr, { small: true });
      }

      if (connection === 'close') {
        if (stableTimer) {
          clearTimeout(stableTimer);
          stableTimer = undefined;
        }

        const statusCode = (lastDisconnect?.error as Boom)?.output?.statusCode;
        const isLoggedOut = statusCode === DisconnectReason.loggedOut;
        const isReplaced = statusCode === DisconnectReason.connectionReplaced;
        const shouldReconnect = !isLoggedOut && !isReplaced;

        isConnected = false;
        console.warn(
          `[WhatsApp] Koneksi terputus (status: ${statusCode ?? 'unknown'}). Reconnect: ${shouldReconnect}`,
        );
        writeSystemLog(
          'WARN',
          `Koneksi WhatsApp terputus (status: ${statusCode ?? 'unknown'}). Reconnect: ${shouldReconnect}`,
        );

        if (isReplaced) {
          console.error(
            '[WhatsApp] Konflik sesi (440): Sesi sedang dipakai oleh server/instance lain (mis. Render). Proses reconnect dihentikan.',
          );
          return;
        }

        if (shouldReconnect) {
          scheduleReconnect(onReady);
        }
      } else if (connection === 'open') {
        isConnected = true;
        console.log('[WhatsApp] Perangkat berhasil terhubung via MongoDB Session!');
        writeSystemLog('INFO', 'Koneksi WhatsApp berhasil tersambung.');

        stableTimer = setTimeout(() => {
          reconnectAttempt = 0;
        }, 10_000);

        if (!isInitialRunDone && onReady) {
          isInitialRunDone = true;
          onReady();
        }
      }
    });
  } catch (error) {
    console.error('[WhatsApp/MongoAuth Error] Gagal menginisialisasi sesi:', error);
    writeSystemLog('ERROR', `Gagal inisialisasi WhatsApp/MongoDB: ${String(error)}`);
  }
}

export function initWhatsAppClient(onReady?: () => void): Promise<void> {
  if (initPromise) return initPromise;
  initPromise = initializeWhatsAppClient(onReady).finally(() => {
    initPromise = null;
  });
  return initPromise;
}

function scheduleReconnect(onReady?: () => void): void {
  if (reconnectTimer) return;
  const delay =
    Math.min(60_000, 1_000 * 2 ** reconnectAttempt) + Math.floor(Math.random() * 500);
  reconnectAttempt++;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    void initWhatsAppClient(onReady);
  }, delay);
}

export function getWhatsAppHealth(): { connected: boolean; mongoPing: boolean } {
  return { connected: isConnected, mongoPing: Boolean(mongoPing) };
}

export async function pingWhatsAppMongo(): Promise<boolean> {
  return mongoPing ? mongoPing() : false;
}

export async function sendWeatherBroadcast(summary: WeatherSummary): Promise<void> {
  const target = ENV.WHATSAPP_TARGET_JID;

  if (!target) {
    console.error('[WhatsApp] Target JID belum disetel di file .env');
    return;
  }

  if (!sock || !isConnected) {
    console.warn('[WhatsApp] Menunggu koneksi WhatsApp stabil sebelum mengirim...');
    writeSystemLog('WARN', 'Upaya pengiriman ditunda: soket WhatsApp belum siap.');
    return;
  }

  try {
    await sock.sendMessage(target, { text: summary.pesanWhatsApp });
    console.log(`[WhatsApp] Pesan berhasil dikirim ke: ${target}`);
    writeSystemLog('INFO', `Broadcast cuaca sukses terkirim ke ${target}`);
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    console.error(`[WhatsApp] Gagal mengirim pesan: ${errorMsg}`);
    writeSystemLog('ERROR', `Gagal mengirim pesan ke ${target}: ${errorMsg}`);
  }
}
