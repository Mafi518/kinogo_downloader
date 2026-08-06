import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  episodeFileName,
  episodePath,
  formatBytes,
  mediaIdentity,
  parseCliArgs,
  sanitizeFilename,
} from '../src/utils.js';
import { chooseQuality } from '../src/adapters/kinogo.js';

test('sanitizeFilename removes unsafe path characters', () => {
  assert.equal(sanitizeFilename('  Lost: S/01? *  '), 'Lost S 01');
  assert.equal(sanitizeFilename('CON'), 'Без названия');
});

test('episode files use simple numbers inside season directories', () => {
  assert.equal(
    episodeFileName({ season: 2, episode: 3, title: 'Остаться / в живых' }),
    '3 серия.mp4',
  );
  assert.equal(
    episodeFileName({ season: 6, episode: 1, episodeEnd: 2, title: 'Lost' }),
    '1-2 серия.mp4',
  );
  assert.equal(
    episodePath('/tmp/out', 'Lost', 2, 3),
    path.join('/tmp/out', 'Lost', 'Сезон 02', '3 серия.mp4'),
  );
});

test('quality preference chooses FullHD variant and falls back to highest', () => {
  const options = ['1080p HD', '1080p FullHD', '720p', '480p'];
  assert.equal(chooseQuality(options, '1080p FullHD'), '1080p FullHD');
  assert.equal(chooseQuality(options, '1080p'), '1080p FullHD');
  assert.equal(chooseQuality(options, '2160p'), '1080p FullHD');
});

test('media identity ignores rotating token and CDN host aliases', () => {
  const first = 'https://host.cinemap.cc/token-a/tvseries/media-id/1080.mp4';
  const alias = 'https://locust.host.cinemap.cc/token-b/tvseries/media-id/1080.mp4';
  const otherEpisode = 'https://host.cinemap.cc/token-c/tvseries/other-id/1080.mp4';
  assert.equal(mediaIdentity(first), mediaIdentity(alias));
  assert.notEqual(mediaIdentity(first), mediaIdentity(otherEpisode));
});

test('CLI parser accepts operational options', () => {
  assert.deepEqual(
    parseCliArgs(['https://kinogo.org/x.html', '--concurrency', '3', '--headless', '--dry-run']),
    { url: 'https://kinogo.org/x.html', concurrency: 3, headless: true, dryRun: true },
  );
});

test('formatBytes uses Russian binary units', () => {
  assert.equal(formatBytes(1024), '1.00 КБ');
  assert.equal(formatBytes(10 * 1024 * 1024), '10.0 МБ');
});
