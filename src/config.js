import path from 'node:path';

export const DEFAULT_PORT = 8420; // HomeTV nutzt 8410

export function loadConfig(env = process.env) {
  const dataDir = path.resolve(env.HOMERADIO_DATA_DIR || '/data');
  return {
    host: env.HOMERADIO_HOST || '0.0.0.0',
    port: Number(env.HOMERADIO_PORT || DEFAULT_PORT),
    musicDir: path.resolve(env.HOMERADIO_MUSIC_DIR || '/music'),
    dataDir,
    dbFile: path.join(dataDir, 'homeradio.db'),
    coverDir: path.join(dataDir, 'covers'),
    settingsFile: path.join(dataDir, 'settings.json'),
    // Adresse, unter der andere Geräte den Server erreichen (leer = automatisch)
    baseUrl: env.HOMERADIO_BASE_URL || '',
    // Minuten zwischen automatischen Scans, 0 = nur beim Start und manuell
    scanIntervalMin: Number(env.HOMERADIO_SCAN_INTERVAL_MINUTES ?? 60),
  };
}
