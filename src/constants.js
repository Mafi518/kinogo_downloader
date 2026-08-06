import path from 'node:path';

export const ROOT_DIR = process.cwd();
export const DEFAULT_OUTPUT_DIR = path.join(ROOT_DIR, 'downloads');
export const DEFAULT_PROFILE_DIR = path.join(ROOT_DIR, '.browser-profile');
export const DEFAULT_LOG_DIR = path.join(ROOT_DIR, 'logs');
export const DEFAULT_CONCURRENCY = 1;
export const DEFAULT_QUALITY = '1080p FullHD';
export const PAGE_TIMEOUT_MS = 90_000;
export const AD_TIMEOUT_MS = 12 * 60_000;
export const RESOLVE_TIMEOUT_MS = 3 * 60_000;

export const CHALLENGE_PATTERNS = [
  /выполнение проверки безопасности/i,
  /checking your browser/i,
  /verify you are human/i,
  /just a moment/i,
  /один момент/i,
];
