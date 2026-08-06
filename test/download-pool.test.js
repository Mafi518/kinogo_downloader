import test from 'node:test';
import assert from 'node:assert/strict';
import { runDownloadPool } from '../src/download-pool.js';

test('download pool never exceeds configured concurrency', async () => {
  const items = Array.from({ length: 12 }, (_, index) => ({ episode: index + 1 }));
  let active = 0;
  let maxActive = 0;
  const resolved = [];

  const results = await runDownloadPool(items, {
    concurrency: 5,
    resolve: async (item) => {
      resolved.push(item.episode);
      return { url: `https://example.test/${item.episode}.mp4` };
    },
    download: async (item) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 15));
      active -= 1;
      return item.episode;
    },
  });

  assert.equal(maxActive, 5);
  assert.deepEqual(resolved, items.map((item) => item.episode));
  assert.equal(results.filter((result) => result.status === 'completed').length, 12);
});

test('download pool reports failures and continues with later episodes', async () => {
  const results = await runDownloadPool([{ episode: 1 }, { episode: 2 }, { episode: 3 }], {
    concurrency: 2,
    resolve: async (item) => {
      if (item.episode === 2) throw new Error('link error');
      return { url: 'ok' };
    },
    download: async (item) => {
      if (item.episode === 3) throw new Error('download error');
      return item.episode;
    },
  });

  assert.equal(results.filter((result) => result.status === 'completed').length, 1);
  assert.equal(results.filter((result) => result.status === 'failed').length, 2);
});
