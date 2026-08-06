import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { downloadMedia, assertNoDrm } from '../src/downloader.js';

const logger = {
  info() {},
  warn() {},
  error() {},
};

test('direct downloader writes bytes and reports completion', async (t) => {
  const body = Buffer.alloc(128 * 1024, 7);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(body, {
    status: 200,
    headers: { 'content-type': 'video/mp4', 'content-length': String(body.length) },
  });
  t.after(() => { globalThis.fetch = originalFetch; });

  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'kinogo-test-'));
  const destination = path.join(directory, 'video.mp4');
  const progress = [];
  const result = await downloadMedia({
    url: 'https://example.test/video.mp4',
    contentType: 'video/mp4',
  }, destination, { logger, onProgress: (value) => progress.push(value) });

  assert.equal(result.bytes, body.length);
  assert.deepEqual(await fs.promises.readFile(destination), body);
  assert.equal(progress.at(-1).percent, 100);
  assert.equal(await exists(`${destination}.part`), false);
});

test('existing completed file is skipped', async () => {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'kinogo-test-'));
  const destination = path.join(directory, 'video.mp4');
  await fs.promises.writeFile(destination, 'done');
  const result = await downloadMedia({ url: 'https://invalid.test/video.mp4' }, destination, { logger });
  assert.equal(result.skipped, true);
  assert.equal(result.bytes, 4);
});

test('partial direct download resumes with a Range request', async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, options) => {
    assert.equal(options.headers.range, 'bytes=5-');
    return new Response(' world', {
      status: 206,
      headers: { 'content-type': 'video/mp4', 'content-length': '6' },
    });
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'kinogo-test-'));
  const destination = path.join(directory, 'video.mp4');
  await fs.promises.writeFile(`${destination}.part`, 'hello');
  const result = await downloadMedia({ url: 'https://example.test/video.mp4' }, destination, { logger });

  assert.equal(result.resumed, true);
  assert.equal(await fs.promises.readFile(destination, 'utf8'), 'hello world');
});

test('HTML error page is not saved as a video', async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('<html>expired</html>', {
    status: 200,
    headers: { 'content-type': 'text/html' },
  });
  t.after(() => { globalThis.fetch = originalFetch; });

  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'kinogo-test-'));
  const destination = path.join(directory, 'video.mp4');
  await assert.rejects(
    downloadMedia({ url: 'https://example.test/video.mp4' }, destination, { logger }),
    /Вместо видео/,
  );
  assert.equal(await exists(destination), false);
});

test('DRM manifests are rejected but ordinary AES-128 HLS is permitted', () => {
  assert.throws(
    () => assertNoDrm('#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://license"'),
    /DRM/,
  );
  assert.doesNotThrow(
    () => assertNoDrm('#EXT-X-KEY:METHOD=AES-128,URI="https://example.test/key"'),
  );
});

async function exists(filePath) {
  return fs.promises.access(filePath).then(() => true, () => false);
}
