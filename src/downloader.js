import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const HLS_CONTENT_TYPE = /application\/(?:x-mpegurl|vnd\.apple\.mpegurl)/i;

export async function downloadMedia(media, destination, { logger, onProgress }) {
  await fs.promises.mkdir(path.dirname(destination), { recursive: true });
  if (await isCompletedFile(destination)) {
    const stat = await fs.promises.stat(destination);
    onProgress?.({ downloaded: stat.size, total: stat.size, percent: 100, skipped: true });
    logger.info('File already exists, skipping', { destination, bytes: stat.size });
    return { destination, bytes: stat.size, skipped: true };
  }

  const isHls = /\.m3u8(?:$|[?#])/i.test(media.url) || HLS_CONTENT_TYPE.test(media.contentType || '');
  return isHls
    ? downloadHls(media, destination, { logger, onProgress })
    : downloadDirect(media, destination, { logger, onProgress });
}

async function downloadDirect(media, destination, { logger, onProgress }) {
  const partial = `${destination}.part`;
  const existing = await fileSize(partial);
  const headers = cleanHeaders(media.headers);
  if (existing > 0) headers.range = `bytes=${existing}-`;

  logger.info('Starting direct download', { url: media.url, destination, existing });
  let response = await fetch(media.url, { headers, redirect: 'follow' });
  if (existing > 0 && response.status === 416) {
    await fs.promises.rename(partial, destination);
    const bytes = await fileSize(destination);
    onProgress?.({ downloaded: bytes, total: bytes, percent: 100 });
    return { destination, bytes, resumed: true };
  }
  if (!response.ok) throw new Error(`Сервер видео ответил HTTP ${response.status}.`);
  const responseType = response.headers.get('content-type') || '';
  if (/text\/html|application\/json/i.test(responseType)) {
    throw new Error(`Вместо видео сервер вернул ${responseType}. Возможно, ссылка истекла.`);
  }

  const resumed = existing > 0 && response.status === 206;
  const start = resumed ? existing : 0;
  if (existing > 0 && !resumed) {
    logger.warn('Server ignored Range; restarting partial download', { url: media.url });
  }
  const contentLength = Number(response.headers.get('content-length')) || 0;
  const total = contentLength > 0 ? start + contentLength : 0;
  let downloaded = start;
  let lastReport = 0;

  const monitor = new TransformStream({
    transform(chunk, controller) {
      downloaded += chunk.byteLength;
      const now = Date.now();
      if (now - lastReport >= 250 || (total > 0 && downloaded >= total)) {
        lastReport = now;
        onProgress?.({
          downloaded,
          total,
          percent: total > 0 ? Math.min(100, downloaded / total * 100) : null,
        });
      }
      controller.enqueue(chunk);
    },
  });

  const target = fs.createWriteStream(partial, { flags: resumed ? 'a' : 'w' });
  await pipeline(Readable.fromWeb(response.body.pipeThrough(monitor)), target);
  await fs.promises.rename(partial, destination);
  onProgress?.({ downloaded, total: total || downloaded, percent: 100 });
  logger.info('Direct download complete', { destination, bytes: downloaded, resumed });
  return { destination, bytes: downloaded, resumed };
}

async function downloadHls(media, destination, { logger, onProgress }) {
  const partial = `${destination}.part.mp4`;
  await fs.promises.rm(partial, { force: true });
  const manifest = await loadManifest(media);
  assertNoDrm(manifest.text);
  const durationMs = await findHlsDuration(manifest, media);
  const headerLines = Object.entries(cleanHeaders(media.headers))
    .filter(([key]) => key.toLowerCase() !== 'cookie' || media.headers.cookie)
    .map(([key, value]) => `${headerName(key)}: ${value}`)
    .join('\r\n');

  const args = ['-hide_banner', '-loglevel', 'warning'];
  if (headerLines) args.push('-headers', `${headerLines}\r\n`);
  args.push(
    '-i', media.url,
    '-map', '0:v?', '-map', '0:a?',
    '-c', 'copy',
    '-movflags', '+faststart',
    '-progress', 'pipe:1', '-nostats',
    '-y', partial,
  );
  logger.info('Starting HLS download with ffmpeg', { url: media.url, destination, durationMs });

  await new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      const lines = stdout.split(/\r?\n/);
      stdout = lines.pop() || '';
      for (const line of lines) {
        const [key, value] = line.split('=', 2);
        if (key === 'out_time_us' || key === 'out_time_ms') {
          const elapsedMs = Number(value) / 1000;
          onProgress?.({
            downloaded: null,
            total: null,
            elapsedMs,
            durationMs,
            percent: durationMs > 0 ? Math.min(99.9, elapsedMs / durationMs * 100) : null,
          });
        }
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr = `${stderr}${chunk}`.slice(-20_000);
    });
    child.on('error', (error) => {
      if (error.code === 'ENOENT') {
        reject(new Error('ffmpeg не найден. Установите ffmpeg и повторите запуск.'));
      } else reject(error);
    });
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg завершился с кодом ${code}: ${stderr.trim()}`));
    });
  });

  await fs.promises.rename(partial, destination);
  const bytes = await fileSize(destination);
  onProgress?.({ downloaded: bytes, total: bytes, percent: 100, durationMs });
  logger.info('HLS download complete', { destination, bytes });
  return { destination, bytes };
}

async function loadManifest(media) {
  const response = await fetch(media.url, { headers: cleanHeaders(media.headers), redirect: 'follow' });
  if (!response.ok) throw new Error(`Не удалось прочитать HLS-манифест: HTTP ${response.status}.`);
  return { text: await response.text(), url: response.url };
}

export function assertNoDrm(manifest) {
  if (/METHOD=SAMPLE-AES/i.test(manifest)
      || /KEYFORMAT=(?:"?)(?:com\.apple\.streamingkeydelivery|com\.microsoft\.playready|urn:uuid:edef8ba9)/i.test(manifest)) {
    throw new Error('Поток защищён DRM; программа не обходит DRM-защиту.');
  }
}

async function findHlsDuration(manifest, media) {
  const directDuration = sumManifestDuration(manifest.text);
  if (directDuration > 0) return directDuration;
  const variants = parseVariants(manifest.text, manifest.url);
  if (variants.length === 0) return 0;
  variants.sort((a, b) => b.bandwidth - a.bandwidth);
  const response = await fetch(variants[0].url, {
    headers: cleanHeaders(media.headers),
    redirect: 'follow',
  });
  if (!response.ok) return 0;
  const text = await response.text();
  assertNoDrm(text);
  return sumManifestDuration(text);
}

function parseVariants(text, baseUrl) {
  const lines = text.split(/\r?\n/);
  const variants = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;
    const bandwidth = Number(line.match(/BANDWIDTH=(\d+)/i)?.[1]) || 0;
    const relative = lines.slice(index + 1).find((candidate) => candidate && !candidate.startsWith('#'));
    if (relative) variants.push({ bandwidth, url: new URL(relative, baseUrl).href });
  }
  return variants;
}

function sumManifestDuration(text) {
  const seconds = [...text.matchAll(/#EXTINF:([\d.]+)/gi)]
    .reduce((total, match) => total + Number(match[1]), 0);
  return seconds * 1000;
}

function cleanHeaders(headers = {}) {
  return Object.fromEntries(Object.entries(headers).filter(([, value]) => value));
}

function headerName(value) {
  return value.split('-').map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join('-');
}

async function isCompletedFile(filePath) {
  return await fileSize(filePath) > 0;
}

async function fileSize(filePath) {
  return fs.promises.stat(filePath).then((stat) => stat.size).catch(() => 0);
}
