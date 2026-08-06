import { checkbox, confirm, input, select } from '@inquirer/prompts';
import cliProgress from 'cli-progress';
import { formatBytes, formatDuration } from './utils.js';

export async function promptUrl(defaultValue) {
  return input({
    message: 'Ссылка на страницу фильма/сериала:',
    default: defaultValue,
    validate: (value) => {
      try {
        const url = new URL(value);
        return url.protocol === 'https:' || 'Нужна HTTPS-ссылка.';
      } catch {
        return 'Введите корректную ссылку.';
      }
    },
  });
}

export async function promptSelection(pageInfo, playerInfo, preferredQuality) {
  const seasons = await checkbox({
    message: 'Сезоны (Пробел — выбрать, Enter — продолжить):',
    choices: playerInfo.seasons.map((season) => ({
      name: season.label,
      value: season.value,
      checked: true,
    })),
    required: true,
    loop: false,
  });

  const episodes = [];
  for (const season of seasons) {
    const available = playerInfo.episodesBySeason.get(season) || [];
    const firstEpisode = await select({
      message: `С какой серии качать сезон ${season}?`,
      choices: available.map((episode) => ({
        name: `${episode.label} и все последующие`,
        value: episode.value,
      })),
      loop: false,
    });
    for (const episode of available.filter((item) => item.value >= firstEpisode)) {
      episodes.push({ season, episode: episode.value, episodeEnd: episode.end });
    }
  }

  const voicesBySeason = {};
  const selectedVoiceLists = seasons.map((season) => playerInfo.voicesBySeason.get(season));
  const sameVoiceSet = selectedVoiceLists.every((list) =>
    JSON.stringify(list.map((item) => item.value)) === JSON.stringify(selectedVoiceLists[0].map((item) => item.value)),
  );
  if (sameVoiceSet) {
    const voice = await promptVoice('Озвучка:', selectedVoiceLists[0]);
    for (const season of seasons) voicesBySeason[season] = voice;
  } else {
    for (let index = 0; index < seasons.length; index += 1) {
      voicesBySeason[seasons[index]] = await promptVoice(
        `Озвучка для сезона ${seasons[index]}:`,
        selectedVoiceLists[index],
      );
    }
  }
  const quality = await input({
    message: 'Предпочтительное качество:',
    default: preferredQuality,
    validate: (value) => /\d{3,4}p|hd|4k/i.test(value) || 'Например: 1080p FullHD',
  });

  return { title: pageInfo.title, seasons, episodes, voicesBySeason, quality };
}

export async function promptPlayer(players) {
  if (players.length === 1) return players[0];
  return select({
    message: 'Плеер:',
    choices: players.map((player) => ({ name: player.label, value: player })),
    loop: false,
  });
}

export function printSummary({ title, player, selection, outputDir, concurrency }) {
  const counts = new Map();
  for (const item of selection.episodes) counts.set(item.season, (counts.get(item.season) || 0) + 1);
  console.log('\nПлан загрузки');
  console.log(`  Название:    ${title}`);
  console.log(`  Плеер:       ${player.label}`);
  console.log(`  Сезоны:      ${[...counts.entries()].map(([season, count]) => `${season} (${count} сер.)`).join(', ')}`);
  console.log(`  Озвучка:     ${Object.entries(selection.voicesBySeason).map(
    ([season, voice]) => `сезон ${season}: ${voice || 'по умолчанию'}`,
  ).join('; ')}`);
  console.log(`  Качество:    ${selection.quality}`);
  console.log(`  Одновременно: ${concurrency === 1 ? 'по одной серии' : `до ${concurrency}`}`);
  console.log(`  Папка:       ${outputDir}\n`);
}

export async function confirmStart() {
  return confirm({ message: 'Начать загрузку?', default: true });
}

export function createStatusReporter(logger) {
  let lastText = '';
  let sink = null;
  const report = (text) => {
    logger.info('Status', { text });
    if (text === lastText) return;
    lastText = text;
    const line = `[${new Date().toLocaleTimeString('ru-RU')}] ${text}`;
    if (sink) sink(line);
    else console.log(line);
  };
  // Во время прогресс-баров вывод через console.log ломает их отрисовку,
  // поэтому статус можно перенаправить в multibar.log (печатает над барами).
  report.redirect = (fn) => { sink = typeof fn === 'function' ? fn : null; };
  return report;
}

export function createProgressDisplay(items) {
  const multibar = new cliProgress.MultiBar({
    clearOnComplete: false,
    hideCursor: true,
    stopOnComplete: false,
    format: '{label} |{bar}| {percentage}% | {details} | {stage}',
    barsize: 24,
    fps: 5,
  }, cliProgress.Presets.shades_classic);
  const bars = new Map();

  for (const item of items) {
    const key = itemKey(item);
    const label = `S${String(item.season).padStart(2, '0')}E${String(item.episode).padStart(2, '0')}${
      item.episodeEnd ? `-${String(item.episodeEnd).padStart(2, '0')}` : ''
    }`;
    bars.set(key, multibar.create(100, 0, {
      label,
      details: '—',
      stage: 'в очереди',
    }));
  }

  return {
    log(text) {
      multibar.log(`${text}\n`);
    },
    state(item, state, extra = {}) {
      const bar = bars.get(itemKey(item));
      if (!bar) return;
      const stages = {
        resolving: 'ищу ссылку на видео…',
        downloading: `скачивается${extra.media?.quality ? ` (${extra.media.quality})` : ''}`,
        completed: extra.value?.skipped ? 'уже был' : 'готово',
        failed: `ошибка: ${shortError(extra.error)}`,
      };
      bar.update(state === 'completed' ? 100 : bar.value, { stage: stages[state] || state });
    },
    progress(item, value) {
      const bar = bars.get(itemKey(item));
      if (!bar) return;
      if (value.total > 0) bar.setTotal(100);
      const percent = value.percent == null ? Math.min(99, bar.value + 0.15) : value.percent;
      let details = value.downloaded != null
        ? `${formatBytes(value.downloaded)}${value.total ? ` / ${formatBytes(value.total)}` : ''}`
        : value.elapsedMs != null
          ? `${formatDuration(value.elapsedMs)}${value.durationMs ? ` / ${formatDuration(value.durationMs)}` : ''}`
          : 'подготовка';
      if (value.skipped) details = 'файл уже существует';
      bar.update(percent, { details });
    },
    stop() {
      multibar.stop();
    },
  };
}

function itemKey(item) {
  return `${item.season}:${item.episode}:${item.episodeEnd || ''}`;
}

function shortError(error) {
  // Сообщения Playwright многострочные (Timeout…\nCall log:\n…). Схлопываем
  // переносы в пробелы, иначе они ломают отрисовку прогресс-баров.
  const text = String(error?.message || error || 'неизвестно').replace(/\s+/g, ' ').trim();
  return text.length > 55 ? `${text.slice(0, 52)}…` : text;
}

async function promptVoice(message, choices) {
  return select({
    message,
    choices: choices.map((item) => ({ name: item.label, value: item.value })),
    loop: false,
  });
}
