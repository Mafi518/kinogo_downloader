import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launchBrowser } from '../src/browser.js';
import { KinogoAdapter } from '../src/adapters/kinogo.js';

const profile = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'kinogo-smoke-'));
const logger = {
  info(message, data) { console.log('INFO', message, data || ''); },
  debug(message, data) { console.log('DEBUG', message, data || ''); },
  warn(message, data) { console.log('WARN', message, data || ''); },
  error(message, data) { console.log('ERROR', message, data || ''); },
};
const status = (message) => console.log('STATUS', message);
const context = await launchBrowser({ profileDir: profile, headless: true, logger });

try {
  const page = context.pages()[0] || await context.newPage();
  const outerHtml = `
    <h1>Остаться в живых</h1>
    <nav><button>Смотреть онлайн</button><button>Плеер 1</button><button>Плеер 3</button></nav>
    <video id="mute-check"></video>
    <iframe id="player"></iframe>
  `;
  await page.goto(`data:text/html;charset=utf-8,${encodeURIComponent(outerHtml)}`);
  await page.waitForTimeout(50);
  assert.equal(await page.locator('#mute-check').evaluate((video) => video.muted), true);
  assert.equal(await page.locator('#mute-check').evaluate((video) => video.volume), 0);
  await page.locator('#player').evaluate((iframe) => {
    iframe.srcdoc = `
      <style>
        body { background:#111;color:white;font:16px sans-serif }
        button { padding:10px;margin:4px;background:#333;color:white }
        .menu { display:inline-flex;flex-direction:column }
      </style>
      <div id="controls">
        <button class="select" data-kind="season">Сезон 1</button>
        <button class="select" data-kind="episode">Серия 1</button>
        <button class="select" data-kind="voice">Дубляж (Первый канал)</button>
      </div>
      <div id="fixture_control_pl-download" style="display:none">
        <pjsdiv id="download" style="cursor: pointer">Скачать</pjsdiv>
      </div>
      <div class="download-content" style="display:none">
        <button>1080p FullHD</button>
        <button>1080p HD</button>
        <button>720p</button>
      </div>
      <script>
        const values = {
          season: ['Сезон 1', 'Сезон 2'],
          episode: ['Серия 1', 'Серия 2', 'Серия 3'],
          voice: ['Дубляж (Первый канал)', 'LostFilm', 'Оригинал'],
        };
        function closeMenus() { document.querySelectorAll('.menu').forEach((node) => node.remove()); }
        document.addEventListener('keydown', (event) => { if (event.key === 'Escape') closeMenus(); });
        document.querySelectorAll('.select').forEach((control) => control.addEventListener('click', () => {
          closeMenus();
          const menu = document.createElement('div');
          menu.className = 'menu';
          values[control.dataset.kind].forEach((label) => {
            const option = document.createElement('button');
            option.className = 'item';
            option.textContent = label;
            option.onclick = () => {
              control.textContent = label;
              closeMenus();
              if (control.dataset.kind === 'voice') {
                setTimeout(() => download.parentElement.style.display = '', 50);
              }
            };
            menu.append(option);
          });
          control.after(menu);
        }));
        document.querySelectorAll('.download-content button').forEach((option) => {
          option.onclick = () => {
            window.open('https://cdn.example.test/lost-s01e01.mp4');
          };
        });
      <\/script>
    `;
  });
  await page.waitForTimeout(100);

  const playerFrame = page.frames().find((frame) => frame !== page.mainFrame());
  const pagesBeforeGuardCheck = context.pages().length;
  const guardedUrls = await playerFrame.evaluate(() => {
    const link = document.createElement('a');
    link.href = 'https://cdn.example.test/from-link.mp4';
    link.target = '_blank';
    document.body.append(link);
    link.click();

    const form = document.createElement('form');
    form.action = 'https://cdn.example.test/from-form.mp4';
    form.target = '_blank';
    document.body.append(form);
    form.requestSubmit();
    return globalThis.__kinogoDrainSuppressedPopups();
  });
  assert.deepEqual(
    guardedUrls.map(({ url, source }) => ({ url, source })),
    [
      { url: 'https://cdn.example.test/from-link.mp4', source: 'target-blank-link' },
      { url: 'https://cdn.example.test/from-form.mp4', source: 'target-blank-form' },
    ],
  );
  assert.equal(context.pages().length, pagesBeforeGuardCheck);

  const adapter = new KinogoAdapter(page, { logger, status });
  const pageInfo = await adapter.inspectPage();
  assert.equal(pageInfo.title, 'Остаться в живых');
  assert.deepEqual(pageInfo.players.map((player) => player.label), ['Смотреть онлайн', 'Плеер 1', 'Плеер 3']);

  const playerInfo = await adapter.inspectPlayer(pageInfo.players[1]);
  assert.deepEqual(playerInfo.seasons.map((season) => season.value), [1, 2]);
  assert.deepEqual(playerInfo.episodesBySeason.get(1).map((episode) => episode.value), [1, 2, 3]);
  assert(playerInfo.voices.some((voice) => voice.value === 'LostFilm'));

  const pagesBeforeResolve = context.pages().length;
  const media = await adapter.resolveEpisode({
    season: 1,
    episode: 2,
    voice: 'LostFilm',
    quality: '1080p FullHD',
  });
  assert.equal(media.url, 'https://cdn.example.test/lost-s01e01.mp4');
  assert.equal(media.quality, '1080p FullHD');
  assert.equal(context.pages().length, pagesBeforeResolve);
  console.log('Adapter smoke test passed.');
} finally {
  await context.close();
  await fs.promises.rm(profile, { recursive: true, force: true });
}
