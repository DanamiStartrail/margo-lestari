import { formatWeatherBroadcast } from './utils/formatter.js';
import type { SourceResult, WeatherItem } from './types/weather.js';
import type { OpenMeteoHourlyResponse } from './types/openmeteo.js';

const nowIso = new Date().toISOString();
const waktuLokal = '2026-12-07 12:00:00';

function mockBmkg(tp: number, desc: string, suhu = 28): SourceResult<WeatherItem> {
  return {
    source: 'bmkg',
    status: 'OK',
    fetchedAt: nowIso,
    data: {
      datetime: nowIso,
      utc_datetime: waktuLokal,
      local_datetime: waktuLokal,
      t: suhu,
      hu: 80,
      tp,
      weather: tp >= 50 ? 95 : tp >= 20 ? 63 : 2,
      weather_desc: desc,
      ws: 10,
      wd: 'NE',
    },
  };
}

function mockOpenMeteo(
  hourlyRain: [number, number, number],
  code: number,
  suhu = 28,
): SourceResult<OpenMeteoHourlyResponse> {
  return {
    source: 'open-meteo',
    status: 'OK',
    fetchedAt: nowIso,
    data: {
      latitude: -5.2933,
      longitude: 105.3409,
      timezone: 'Asia/Jakarta',
      hourly: {
        time: ['2026-12-07T12:00', '2026-12-07T13:00', '2026-12-07T14:00'],
        precipitation: hourlyRain,
        precipitation_probability: [20, 40, 60],
        temperature_2m: [suhu, suhu - 1, suhu - 1],
        relative_humidity_2m: [80, 82, 85],
        dew_point_2m: [23, 23, 23],
        cloud_cover: [60, 75, 85],
        surface_pressure: [1009, 1008, 1008],
        cape: [400, 600, 800],
        wind_speed_10m: [10, 12, 14],
        wind_gusts_10m: [18, 22, 25],
        weather_code: [code, code, code],
      },
    },
  };
}

const mockBmkgError: SourceResult<WeatherItem> = {
  source: 'bmkg',
  status: 'ERROR',
  data: null,
  fetchedAt: nowIso,
  error: 'Request timeout 10000ms',
};

const mockOpenMeteoError: SourceResult<OpenMeteoHourlyResponse> = {
  source: 'open-meteo',
  status: 'ERROR',
  data: null,
  fetchedAt: nowIso,
  error: 'Network unreachable',
};

const scenarios = [
  {
    nama: '1. KONDISI NORMAL (AMAN)',
    bmkg: mockBmkg(0.2, 'Cerah Berawan', 30),
    openMeteo: mockOpenMeteo([0.0, 0.1, 0.2], 2, 29.5),
  },
  {
    nama: '2. SELISIH PREDIKSI (WASPADA - BMKG Aman, Open-Meteo 24 mm/3j)',
    bmkg: mockBmkg(1.0, 'Berawan', 27),
    openMeteo: mockOpenMeteo([8.0, 10.0, 6.0], 63, 25.5),
  },
  {
    nama: '3. HUJAN LEBAT EKSTREM (SIAGA + KONTAK DARURAT)',
    bmkg: mockBmkg(55.0, 'Hujan Lebat', 23),
    openMeteo: mockOpenMeteo([20.0, 22.0, 18.0], 95, 22.8),
  },
  {
    nama: '4. SATU API GAGAL SAAT HUJAN LEBAT (SIAGA + PARTIAL_DATA)',
    bmkg: mockBmkgError,
    openMeteo: mockOpenMeteo([18.0, 20.0, 16.0], 82, 23.0),
  },
  {
    nama: '5. KEDUA API GAGAL (DATA_TIDAK_TERSEDIA)',
    bmkg: mockBmkgError,
    openMeteo: mockOpenMeteoError,
  },
];

for (const item of scenarios) {
  const result = formatWeatherBroadcast(item.bmkg, item.openMeteo);
  console.log('\n==================================================');
  console.log(`SKENARIO: ${item.nama}`);
  console.log(`STATUS: ${result.status} | KUALITAS DATA: ${result.dataQuality}`);
  console.log('--------------------------------------------------');
  console.log(result.pesanWhatsApp);
}
console.log('\n==================================================\n');
