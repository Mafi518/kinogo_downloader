import path from 'node:path';

const INVALID_PATH_CHARS = /[<>:"/\\|?*\u0000-\u001F]/g;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

export function sanitizeFilename(value, fallback = 'Без названия') {
  const cleaned = String(value ?? '')
    .normalize('NFKC')
    .replace(INVALID_PATH_CHARS, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/g, '')
    .trim();
  if (!cleaned || WINDOWS_RESERVED.test(cleaned)) return fallback;
  return cleaned.slice(0, 160);
}

export function pad(value, width = 2) {
  return String(value).padStart(width, '0');
}

export function parseNumber(value, fallback = 0) {
  const match = String(value ?? '').match(/\d+/);
  return match ? Number(match[0]) : fallback;
}

export function normalizeLabel(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

export function mediaIdentity(value) {
  const url = new URL(value);
  const stablePath = url.pathname.match(/\/(?:tvseries|movies?|serials?)\/.+$/i)?.[0];
  return stablePath || `${url.hostname}${url.pathname}`;
}

export function episodeFileName({ episode, episodeEnd, extension = '.mp4' }) {
  const ext = extension.startsWith('.') ? extension : `.${extension}`;
  const number = episodeEnd ? `${episode}-${episodeEnd}` : episode;
  return `${number} серия${ext}`;
}

export function episodePath(outputDir, title, season, episode, extension = '.mp4', episodeEnd) {
  const root = path.join(outputDir, sanitizeFilename(title));
  const seasonDir = path.join(root, `Сезон ${pad(season)}`);
  return path.join(seasonDir, episodeFileName({ episode, episodeEnd, extension }));
}

export function formatBytes(value) {
  if (!Number.isFinite(value) || value < 0) return '—';
  const units = ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'];
  let size = value;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  const digits = size >= 100 || unit === 0 ? 0 : size >= 10 ? 1 : 2;
  return `${size.toFixed(digits)} ${units[unit]}`;
}

export function formatDuration(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = seconds % 60;
  return hours > 0
    ? `${pad(hours)}:${pad(minutes)}:${pad(rest)}`
    : `${pad(minutes)}:${pad(rest)}`;
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function uniqueBy(items, key) {
  const seen = new Set();
  return items.filter((item) => {
    const value = key(item);
    if (seen.has(value)) return false;
    seen.add(value);
    return true;
  });
}

export function parseCliArgs(argv) {
  const args = { url: null, headless: false, dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--') && !args.url) args.url = token;
    else if (token === '--headless') args.headless = true;
    else if (token === '--dry-run') args.dryRun = true;
    else if (token === '--keep-browser') args.keepBrowser = true;
    else if (token === '--url') args.url = argv[++i];
    else if (token === '--output') args.outputDir = path.resolve(argv[++i]);
    else if (token === '--profile') args.profileDir = path.resolve(argv[++i]);
    else if (token === '--concurrency') args.concurrency = Number(argv[++i]);
    else if (token === '--quality') args.quality = argv[++i];
    else if (token === '--help' || token === '-h') args.help = true;
    else throw new Error(`Неизвестный аргумент: ${token}`);
  }
  return args;
}
