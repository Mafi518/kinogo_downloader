#!/usr/bin/env node
import path from 'node:path';
import process from 'node:process';
import fs from 'node:fs';
import {
  DEFAULT_CONCURRENCY,
  DEFAULT_LOG_DIR,
  DEFAULT_OUTPUT_DIR,
  DEFAULT_PROFILE_DIR,
  DEFAULT_QUALITY,
} from './constants.js';
import { launchBrowser, openAndWaitForContent } from './browser.js';
import { KinogoAdapter } from './adapters/kinogo.js';
import { downloadMedia } from './downloader.js';
import { runDownloadPool } from './download-pool.js';
import { createLogger } from './logger.js';
import {
  confirmStart,
  createProgressDisplay,
  createStatusReporter,
  printSummary,
  promptPlayer,
  promptSelection,
  promptUrl,
} from './ui.js';
import {
  episodePath,
  mediaIdentity,
  parseCliArgs,
  sanitizeFilename,
  sleep,
} from './utils.js';

const HELP = `
Использование:
  npm start -- <url>
  node src/index.js --url <url> [параметры]

Параметры:
  --output <папка>       Куда сохранять (по умолчанию: downloads)
  --profile <папка>      Постоянный профиль Chrome
  --concurrency <1-5>    Одновременных загрузок (по умолчанию: 1 — по одной серии)
  --quality <текст>      Предпочтительное качество (по умолчанию: 1080p FullHD)
  --headless             Запуск без окна (не подходит для первой проверки Cloudflare)
  --dry-run              Только анализ, выбор и сводка
  --keep-browser         Не закрывать браузер после выполнения
  --help                 Эта справка
`;

let logger;
let context;
let page;

try {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    console.log(HELP.trim());
    process.exit(0);
  }
  const concurrency = Number.isInteger(args.concurrency) ? args.concurrency : DEFAULT_CONCURRENCY;
  if (concurrency < 1 || concurrency > 5) throw new Error('--concurrency должен быть от 1 до 5.');

  const outputDir = args.outputDir || DEFAULT_OUTPUT_DIR;
  const profileDir = args.profileDir || DEFAULT_PROFILE_DIR;
  logger = await createLogger(DEFAULT_LOG_DIR);
  const status = createStatusReporter(logger);
  const url = args.url || await promptUrl('https://kinogo.org/11747-ostatsya-v-zhivyh.html');
  validateUrl(url);

  status('Запускаю Chrome без звука…');
  context = await launchBrowser({ profileDir, headless: args.headless, logger });
  page = context.pages()[0] || await context.newPage();
  await openAndWaitForContent(page, url, {
    logger,
    onChallenge: () => status('Завершите проверку Cloudflare в открытом окне Chrome. Ожидание до 10 минут…'),
  });

  const adapter = new KinogoAdapter(page, { logger, status });
  status('Читаю название и доступные плееры…');
  const pageInfo = await adapter.inspectPage();
  const player = await promptPlayer(pageInfo.players);
  status(`Проверяю сезоны, серии и озвучки в «${player.label}»…`);
  const playerInfo = await adapter.inspectPlayer(player);
  const selection = await promptSelection(pageInfo, playerInfo, args.quality || DEFAULT_QUALITY);
  printSummary({ title: pageInfo.title, player, selection, outputDir, concurrency });

  if (args.dryRun) {
    status('Dry-run завершён, файлы не скачивались.');
  } else if (await confirmStart()) {
    const items = selection.episodes.map((item) => ({ ...item, title: pageInfo.title }));
    const progress = createProgressDisplay(items);
    // Статус уходит в одну строку живого кадра: так он всегда виден внизу
    // и не добавляет новых строк, из-за которых вывод раньше уезжал вверх.
    status.redirect((line) => progress.status(line));
    logger.info('Download plan accepted', {
      url,
      title: pageInfo.title,
      player,
      selection,
      outputDir,
      concurrency,
    });

    // PlayerJS может оставить обработчик скачивания от предыдущей серии даже
    // после переключения плейлиста, поэтому между сериями нужна перезагрузка.
    // После reset адаптер принудительно применяет восстановленные из
    // localStorage значения, чтобы новый плеер действительно инициализировался.
    const resolvedUrls = new Set();
    const resolvedMediaOwners = new Map();
    let needsRefresh = false;
    const episodeKey = (item) => `S${item.season}E${item.episode}`;

    const reopenPage = async () => {
      await openAndWaitForContent(page, url, {
        logger,
        onChallenge: () => status('Завершите проверку Cloudflare в открытом окне Chrome. Ожидание до 10 минут…'),
      });
      adapter.reset();
      await adapter.selectPlayer(player);
    };

    const resolveEpisodeReliably = async (item) => {
      const key = episodeKey(item);
      const maxAttempts = 3;
      let lastError;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
          if (needsRefresh) {
            status(`Обновляю страницу для ${key}${attempt > 1 ? ` (попытка ${attempt})` : ''}…`);
            await reopenPage();
            needsRefresh = false;
          }
          const media = await adapter.resolveEpisode({
            season: item.season,
            episode: item.episode,
            voice: selection.voicesBySeason[item.season],
            quality: selection.quality,
            rejectUrls: new Set(resolvedUrls),
          });
          const identity = mediaIdentity(media.url);
          const owner = resolvedMediaOwners.get(identity);
          if (owner && owner !== key) {
            throw new Error(`Плеер вернул ссылку уже обработанной серии ${owner} — источник не переключился.`);
          }
          resolvedUrls.add(media.url);
          resolvedMediaOwners.set(identity, key);
          needsRefresh = true;
          return media;
        } catch (error) {
          lastError = error;
          needsRefresh = true;
          logger.warn('Resolve attempt failed', {
            season: item.season, episode: item.episode, attempt, error: error.message,
          });
        }
      }
      throw lastError;
    };

    const downloadEpisodeReliably = async (item, media) => {
      const destination = episodePath(
        outputDir, pageInfo.title, item.season, item.episode, '.mp4', item.episodeEnd,
      );
      const maxAttempts = 3;
      let lastError;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
          return await downloadMedia(media, destination, {
            logger,
            onProgress: (value) => progress.progress(item, value),
          });
        } catch (error) {
          lastError = error;
          logger.warn('Download attempt failed', {
            season: item.season, episode: item.episode, attempt, error: error.message,
          });
          if (attempt < maxAttempts) await sleep(2_000 * attempt);
        }
      }
      throw lastError;
    };

    let results;
    try {
      results = await runDownloadPool(items, {
        concurrency,
        onState: (item, state, extra) => {
          progress.state(item, state, extra);
          if (state === 'failed') {
            logger.error('Episode failed', {
              season: item.season,
              episode: item.episode,
              phase: extra.phase,
              error: extra.error?.message,
              stack: extra.error?.stack,
            });
          }
        },
        resolve: (item) => resolveEpisodeReliably(item),
        download: (item, media) => downloadEpisodeReliably(item, media),
      });
    } finally {
      progress.stop();
      status.redirect(null);
    }

    const completed = results.filter((result) => result.status === 'completed').length;
    const failed = results.filter((result) => result.status === 'failed');
    console.log(`\nГотово: ${completed} из ${items.length}. Ошибок: ${failed.length}.`);
    console.log(`Файлы: ${path.join(outputDir, sanitizeFilename(pageInfo.title))}`);
    console.log(`Подробный лог: ${logger.filePath}`);
    if (failed.length > 0) {
      for (const result of failed) {
        console.error(`  S${result.item.season}E${result.item.episode}: ${result.error.message}`);
      }
      process.exitCode = 2;
    }
  } else {
    status('Загрузка отменена.');
  }

  if (!args.keepBrowser) await context.close();
} catch (error) {
  console.error(`\nОшибка: ${error.message}`);
  logger?.error('Fatal error', { error: error.message, stack: error.stack });
  if (page && !page.isClosed() && logger?.filePath) {
    const base = logger.filePath.replace(/\.jsonl$/, '-failure');
    await Promise.all([
      page.screenshot({ path: `${base}.png`, fullPage: true }).catch(() => {}),
      page.content().then((html) => fs.promises.writeFile(`${base}.html`, html)).catch(() => {}),
    ]);
    console.error(`Диагностика: ${base}.png и ${base}.html`);
  }
  process.exitCode = 1;
  await context?.close().catch(() => {});
} finally {
  await logger?.close().catch(() => {});
}

function validateUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:') throw new Error('Поддерживаются только HTTPS-ссылки.');
  if (!(url.hostname === 'kinogo.org' || url.hostname.endsWith('.kinogo.org'))) {
    throw new Error('Этот адаптер предназначен для страниц kinogo.org.');
  }
}
