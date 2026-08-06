// Компактный «живой» вывод прогресса для консоли.
//
// Почему не cli-progress: MultiBar печатает по одной строке на каждый элемент
// и перерисовывает их, поднимая курсор на число созданных строк. Если строк
// больше, чем высота терминала, либо строка длиннее ширины окна (терминал
// переносит её), счётчик строк перестаёт совпадать с реальным выводом: кадры
// дублируются, окно «растёт» по вертикали и уезжает вверх с разрывами.
//
// Здесь кадр всегда:
//   * не выше терминала — лишние серии сворачиваются в одну строку;
//   * не шире терминала — каждая строка обрезается, переносов не бывает;
//   * показывает только активный сезон — завершённый сезон уходит одной
//     итоговой строкой в историю, а на его месте появляется следующий.

import process from 'node:process';
import { formatBytes, formatDuration } from './utils.js';

const CSI = '\u001B[';
const DEFAULT_WIDTH = 80;
const DEFAULT_HEIGHT = 24;
const MIN_WIDTH = 20;
const MAX_WIDTH = 140;
const MIN_HEIGHT = 5;
const MAX_HEIGHT = 200;
const MIN_BAR = 6;
const MAX_BAR = 24;
const FRAME_INTERVAL_MS = 120;
const ERROR_LIMIT = 60;
const FINISHED = new Set(['completed', 'failed']);

export function clamp(value, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return min;
  return Math.min(max, Math.max(min, Math.trunc(number)));
}

// Любой перенос строки внутри кадра ломает фиксированную высоту, поэтому все
// внешние тексты (статусы, ошибки Playwright, ffmpeg) схлопываем в одну строку.
export function oneLine(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

export function truncate(value, width) {
  const chars = Array.from(oneLine(value));
  if (width <= 0) return '';
  if (chars.length <= width) return chars.join('');
  return `${chars.slice(0, Math.max(0, width - 1)).join('')}…`;
}

export function episodeKey(item) {
  return `${item.season}:${item.episode}:${item.episodeEnd || ''}`;
}

export function episodeLabel(episode) {
  const number = episode.episodeEnd
    ? `${episode.episode}-${episode.episodeEnd}`
    : `${episode.episode}`;
  return `Серия - ${number}`;
}

export function shortError(error) {
  const text = oneLine(error?.message || error || 'неизвестно');
  return text.length > ERROR_LIMIT ? `${text.slice(0, ERROR_LIMIT - 1)}…` : text;
}

function isFinished(episode) {
  return FINISHED.has(episode.status);
}

export function createProgressState(items, title) {
  const episodes = items.map((item) => ({
    key: episodeKey(item),
    season: Number(item.season),
    episode: Number(item.episode),
    episodeEnd: item.episodeEnd ? Number(item.episodeEnd) : null,
    status: 'queued',
    percent: 0,
    percentKnown: true,
    details: '',
    quality: '',
    error: '',
    skipped: false,
    reportedPercent: -1,
  }));
  const seasons = [...new Set(episodes.map((episode) => episode.season))].sort((a, b) => a - b);
  return {
    title: oneLine(title || items[0]?.title || 'Загрузка'),
    episodes,
    seasons,
    status: '',
    reportedSeasons: new Set(),
  };
}

// Активный сезон — первый, в котором осталась незавершённая серия.
export function activeSeason(state) {
  const pending = state.episodes.find((episode) => !isFinished(episode));
  if (pending) return pending.season;
  return state.seasons.length > 0 ? state.seasons[state.seasons.length - 1] : null;
}

export function episodeDetail(episode) {
  switch (episode.status) {
    case 'resolving':
      return 'ищу ссылку…';
    case 'downloading': {
      const amount = episode.details || 'подготовка';
      return episode.quality ? `${amount} · ${episode.quality}` : amount;
    }
    case 'completed':
      return episode.skipped ? 'уже скачано' : 'готово';
    case 'failed':
      return `ошибка: ${episode.error || 'неизвестно'}`;
    default:
      return 'в очереди';
  }
}

export function renderBar(episode, size, { ascii = false } = {}) {
  const width = clamp(size, MIN_BAR, MAX_BAR);
  const full = ascii ? '#' : '█';
  const empty = ascii ? '-' : '░';
  const unknown = ascii ? '.' : '·';
  if (episode.status === 'failed' || !episode.percentKnown) return `[${unknown.repeat(width)}]`;
  const filled = clamp(Math.round((episode.percent / 100) * width), 0, width);
  return `[${full.repeat(filled)}${empty.repeat(width - filled)}]`;
}

export function formatEpisodeRow(episode, { width, labelWidth, barSize, ascii = false }) {
  const label = episodeLabel(episode).padEnd(labelWidth);
  const percent = episode.percentKnown
    ? `${String(Math.round(episode.percent)).padStart(3, ' ')}%`
    : '   —';
  return truncate(
    `  ${label}  ${renderBar(episode, barSize, { ascii })} ${percent}  ${episodeDetail(episode)}`,
    width,
  );
}

// Если серий больше, чем строк в терминале, показываем окно вокруг активной
// серии и одной строкой сообщаем, сколько скрыто. Высота кадра не растёт.
export function pickWindow(episodes, budget) {
  if (episodes.length <= budget) {
    return { visible: episodes, hiddenAbove: 0, hiddenBelow: 0 };
  }
  const rows = Math.max(1, budget - 1);
  const pendingIndex = episodes.findIndex((episode) => !isFinished(episode));
  const anchor = pendingIndex === -1 ? episodes.length - 1 : pendingIndex;
  const start = clamp(anchor - 1, 0, Math.max(0, episodes.length - rows));
  const visible = episodes.slice(start, start + rows);
  return {
    visible,
    hiddenAbove: start,
    hiddenBelow: episodes.length - start - visible.length,
  };
}

export function buildFrame(state, { width = DEFAULT_WIDTH, height = DEFAULT_HEIGHT, ascii = false } = {}) {
  const safeWidth = clamp(width, MIN_WIDTH, MAX_WIDTH);
  const safeHeight = clamp(height, MIN_HEIGHT, MAX_HEIGHT);
  const season = activeSeason(state);
  const episodes = state.episodes.filter((episode) => episode.season === season);
  const statusLine = state.status ? truncate(`> ${state.status}`, safeWidth) : null;
  const lines = [truncate(state.title, safeWidth)];
  if (season == null || episodes.length === 0) {
    return statusLine ? [...lines, statusLine] : lines;
  }

  const done = episodes.filter(isFinished).length;
  const position = state.seasons.length > 1
    ? `   (сезон ${state.seasons.indexOf(season) + 1} из ${state.seasons.length})`
    : '';
  lines.push(truncate(`Сезон - ${season}   ${done} из ${episodes.length}${position}`, safeWidth));

  // Одна строка запаса: если кадр займёт всю высоту, терминал прокрутится и
  // перерисовка курсором вверх снова разъедется.
  const reserved = lines.length + (statusLine ? 1 : 0) + 1;
  const budget = Math.max(1, safeHeight - reserved);
  const { visible, hiddenAbove, hiddenBelow } = pickWindow(episodes, budget);
  const labelWidth = Math.max(
    9,
    ...visible.map((episode) => Array.from(episodeLabel(episode)).length),
  );
  const barSize = clamp(safeWidth - labelWidth - 26, MIN_BAR, MAX_BAR);
  for (const episode of visible) {
    lines.push(formatEpisodeRow(episode, { width: safeWidth, labelWidth, barSize, ascii }));
  }
  if (hiddenAbove > 0 || hiddenBelow > 0) {
    lines.push(truncate(`  … скрыто серий: выше ${hiddenAbove}, ниже ${hiddenBelow}`, safeWidth));
  }
  return statusLine ? [...lines, statusLine] : lines;
}

function describeAmount(value) {
  if (value.skipped) return 'файл уже есть';
  if (value.downloaded != null) {
    return `${formatBytes(value.downloaded)}${value.total ? ` / ${formatBytes(value.total)}` : ''}`;
  }
  if (value.elapsedMs != null) {
    return `${formatDuration(value.elapsedMs)}${value.durationMs ? ` / ${formatDuration(value.durationMs)}` : ''}`;
  }
  return 'подготовка';
}

export function createProgressView(items, options = {}) {
  const stream = options.stream || process.stdout;
  const isTty = options.isTty ?? Boolean(stream.isTTY);
  const ascii = options.ascii ?? process.env.KINOGO_ASCII_PROGRESS === '1';
  const frameIntervalMs = options.frameIntervalMs ?? FRAME_INTERVAL_MS;
  const state = createProgressState(items, options.title);

  let renderedLines = 0;
  let timer = null;
  let stopped = false;
  let cursorHidden = false;

  const size = () => ({
    width: clamp(options.width ?? stream.columns ?? DEFAULT_WIDTH, MIN_WIDTH, MAX_WIDTH),
    height: clamp(options.height ?? stream.rows ?? DEFAULT_HEIGHT, MIN_HEIGHT, MAX_HEIGHT),
  });

  const erase = () => {
    if (renderedLines === 0) return;
    // Поднимаемся к началу кадра и стираем всё до конца экрана.
    stream.write(`${CSI}${renderedLines}A\r${CSI}0J`);
    renderedLines = 0;
  };

  const paint = () => {
    if (!isTty || stopped) return;
    const lines = buildFrame(state, { ...size(), ascii });
    erase();
    stream.write(`${lines.join('\n')}\n`);
    renderedLines = lines.length;
  };

  const schedule = () => {
    if (!isTty || stopped || timer) return;
    timer = setTimeout(() => {
      timer = null;
      paint();
    }, frameIntervalMs);
    timer.unref?.();
  };

  const plain = (text) => {
    const line = oneLine(text);
    if (!isTty && line) stream.write(`${line}\n`);
  };

  const log = (text) => {
    const line = oneLine(text);
    if (!line) return;
    if (!isTty) {
      stream.write(`${line}\n`);
      return;
    }
    erase();
    stream.write(`${truncate(line, size().width)}\n`);
    paint();
  };

  const showCursor = () => {
    if (!cursorHidden) return;
    cursorHidden = false;
    stream.write(`${CSI}?25h`);
  };

  const onResize = () => paint();

  const detach = () => {
    stream.off?.('resize', onResize);
    process.off?.('exit', showCursor);
  };

  const find = (item) => state.episodes.find((episode) => episode.key === episodeKey(item));

  // Как только сезон полностью закрыт, он уходит одной строкой в историю —
  // на его месте в кадре появляется следующий сезон.
  const reportFinishedSeasons = () => {
    for (const season of state.seasons) {
      if (state.reportedSeasons.has(season)) continue;
      const episodes = state.episodes.filter((episode) => episode.season === season);
      if (!episodes.every(isFinished)) break;
      state.reportedSeasons.add(season);
      const completed = episodes.filter((episode) => episode.status === 'completed').length;
      const failed = episodes.length - completed;
      log(`Сезон ${season}: готово ${completed} из ${episodes.length}${failed > 0 ? `, с ошибками ${failed}` : ''}`);
    }
  };

  if (isTty) {
    cursorHidden = true;
    stream.write(`${CSI}?25l`);
    stream.on?.('resize', onResize);
    process.on?.('exit', showCursor);
    paint();
  }

  return {
    log,
    status(text) {
      const line = oneLine(text);
      if (line === state.status) return;
      state.status = line;
      if (isTty) schedule();
      else plain(line);
    },
    state(item, next, extra = {}) {
      const episode = find(item);
      if (!episode) return;
      episode.status = next;
      if (next === 'downloading') episode.quality = oneLine(extra.media?.quality || '');
      if (next === 'completed') {
        episode.percent = 100;
        episode.percentKnown = true;
        episode.skipped = Boolean(extra.value?.skipped);
      }
      if (next === 'failed') episode.error = shortError(extra.error);
      if (!isTty) plain(`[Сезон ${episode.season} · ${episodeLabel(episode)}] ${episodeDetail(episode)}`);
      reportFinishedSeasons();
      schedule();
    },
    progress(item, value = {}) {
      const episode = find(item);
      if (!episode) return;
      if (value.percent == null) {
        episode.percentKnown = false;
      } else {
        episode.percentKnown = true;
        episode.percent = Math.min(100, Math.max(0, Number(value.percent) || 0));
      }
      if (value.skipped) episode.skipped = true;
      episode.details = describeAmount(value);
      if (!isTty && episode.percentKnown) {
        const milestone = Math.floor(episode.percent / 25) * 25;
        if (milestone > episode.reportedPercent) {
          episode.reportedPercent = milestone;
          plain(`[Сезон ${episode.season} · ${episodeLabel(episode)}] ${milestone}% — ${episodeDetail(episode)}`);
        }
      }
      schedule();
    },
    stop() {
      if (stopped) return;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      paint();
      stopped = true;
      showCursor();
      detach();
    },
    // Для тестов и диагностики: текущий кадр и состояние без побочных эффектов.
    frame(override = {}) {
      return buildFrame(state, { ...size(), ascii, ...override });
    },
    snapshot() {
      return state;
    },
  };
}
