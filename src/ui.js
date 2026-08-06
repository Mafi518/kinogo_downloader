import { checkbox, confirm, input, select } from '@inquirer/prompts';
import { createProgressView } from './progress-view.js';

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
  // Во время загрузки console.log ломает отрисовку кадра и бесконечно тянет вывод
  // вниз, поэтому статус перенаправляется в одну строку живого кадра.
  report.redirect = (fn) => { sink = typeof fn === 'function' ? fn : null; };
  return report;
}

// Живой кадр загрузки: название, активный сезон, серии с прогресс-барами и
// одна строка статуса. Реализация и причины отказа от cli-progress — в progress-view.js.
export function createProgressDisplay(items, options = {}) {
  return createProgressView(items, options);
}

async function promptVoice(message, choices) {
  return select({
    message,
    choices: choices.map((item) => ({ name: item.label, value: item.value })),
    loop: false,
  });
}
