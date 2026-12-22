import path from 'node:path';

export const DEFAULT_PORT = 8420; // HomeTV uses 8410

export function loadConfig(env = process.env) {
  const dataDir = path.resolve(env.HOMERADIO_DATA_DIR || '/data');
  return {
    host: env.HOMERADIO_HOST || '0.0.0.0',
    port: Number(env.HOMERADIO_PORT || DEFAULT_PORT),
    musicDir: path.resolve(env.HOMERADIO_MUSIC_DIR || '/music'),
    dataDir,
    dbFile: path.join(dataDir, 'homeradio.db'),
    coverDir: path.join(dataDir, 'covers'),
    artworkDir: path.join(dataDir, 'artwork'),
    // seek-exact copies of tracks for channels, the oldest are removed above this size
    cacheDir: path.join(dataDir, 'cache'),
    cacheBytes: Math.max(100, Number(env.HOMERADIO_CACHE_MB) || 2048) * 1024 * 1024,
    // look up covers for radio titles online (iTunes, MusicBrainz); off = only the own library
    radioArtwork: !/^(0|false|no|off)$/i.test(env.HOMERADIO_RADIO_ARTWORK || ''),
    settingsFile: path.join(dataDir, 'settings.json'),
    // Address other devices use to reach the server (empty = automatic)
    baseUrl: env.HOMERADIO_BASE_URL || '',
    // Minutes between automatic scans, 0 = only at start and on demand
    // UI language for clients that have not chosen one (locales in public/locales)
    language: env.HOMERADIO_LANGUAGE || 'de',
    // Optional PIN that protects everything except the guest wish page
    djPin: env.HOMERADIO_DJ_PIN || '',
    // Use the top-level folder as genre when a file has no genre tag
    folderGenre: !/^(0|false|no|off)$/i.test(env.HOMERADIO_FOLDER_GENRE || ''),
    // Background audio analysis for smoother transitions (needs ffmpeg)
    analysis: !/^(0|false|no|off)$/i.test(env.HOMERADIO_ANALYSIS || ''),
    // share of time the analysis may work, in percent (it rests in between)
    analysisLoad: Math.max(5, Math.min(100, Number(env.HOMERADIO_ANALYSIS_LOAD) || 50)) / 100,
    ffmpeg: env.HOMERADIO_FFMPEG || 'ffmpeg',
    // AirPlay zone: OwnTone's address (empty = off) and the address OwnTone uses to fetch our stream
    owntoneUrl: env.HOMERADIO_OWNTONE_URL || '',
    airplayStreamBase: env.HOMERADIO_AIRPLAY_STREAM_BASE || `http://127.0.0.1:${Number(env.HOMERADIO_PORT || DEFAULT_PORT)}`,
    scanIntervalMin: Number(env.HOMERADIO_SCAN_INTERVAL_MINUTES ?? 60),
  };
}
