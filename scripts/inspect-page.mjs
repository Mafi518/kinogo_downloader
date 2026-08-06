import fs from 'node:fs';
import path from 'node:path';
import { launchBrowser, openAndWaitForContent } from '../src/browser.js';
import { KinogoAdapter } from '../src/adapters/kinogo.js';

const positional = process.argv.slice(2).filter((token) => !token.startsWith('--'));
const url = positional[0];
if (!url) {
  console.error('Usage: npm run inspect -- <url> [--headless]');
  process.exit(1);
}

const logger = {
  info(message, data) { console.error('[info]', message, data || ''); },
  debug(message, data) { console.error('[debug]', message, data || ''); },
  warn(message, data) { console.error('[warn]', message, data || ''); },
  error(message, data) { console.error('[error]', message, data || ''); },
};
const profileDir = path.join(process.cwd(), '.inspect-profile');
await fs.promises.mkdir(profileDir, { recursive: true });
const context = await launchBrowser({
  profileDir,
  headless: process.argv.includes('--headless'),
  logger,
});

try {
  const page = context.pages()[0] || await context.newPage();
  await openAndWaitForContent(page, url, {
    logger,
    onChallenge: () => console.error('Завершите проверку Cloudflare в окне Chrome…'),
  });
  if (process.argv.includes('--frames')) {
    const frames = [];
    for (const frame of page.frames()) {
      frames.push({
        url: frame.url(),
        body: (await frame.locator('body').innerText().catch(() => '')).slice(0, 5_000),
        html: (await frame.content().catch(() => '')).slice(0, 10_000),
      });
    }
    const playerElements = await page.locator('.js-player-tabs, [class*="player"] iframe, iframe').evaluateAll(
      (elements) => elements.map((element) => element.outerHTML),
    ).catch(() => []);
    console.log(JSON.stringify({ frames, playerElements }, null, 2));
  } else if (process.argv.includes('--adapter')) {
    const adapter = new KinogoAdapter(page, {
      logger,
      status: (message) => console.error('[status]', message),
    });
    const pageInfo = await adapter.inspectPage();
    const playerInfo = await adapter.inspectPlayer(pageInfo.players[0]);
    let resolvedMedia;
    if (process.argv.includes('--resolve')) {
      const firstSeason = playerInfo.seasons[0].value;
      const firstEpisode = playerInfo.episodesBySeason.get(firstSeason)[0].value;
      const voice = playerInfo.voicesBySeason.get(firstSeason)[0].value;
      const media = await adapter.resolveEpisode({
        season: firstSeason,
        episode: firstEpisode,
        voice,
        quality: '1080p FullHD',
      });
      const probeResponse = await fetch(media.url, {
        headers: { ...media.headers, range: 'bytes=0-1023' },
        redirect: 'follow',
      });
      const reader = probeResponse.body?.getReader();
      const firstChunk = reader ? await reader.read() : { value: new Uint8Array() };
      await reader?.cancel().catch(() => {});
      const mediaUrl = new URL(media.url);
      resolvedMedia = {
        protocol: mediaUrl.protocol,
        host: mediaUrl.host,
        pathnameExtension: path.extname(mediaUrl.pathname),
        source: media.source,
        contentType: media.contentType,
        quality: media.quality,
        hasHeaders: Object.keys(media.headers || {}).length > 0,
        probe: {
          status: probeResponse.status,
          contentType: probeResponse.headers.get('content-type'),
          contentRange: probeResponse.headers.get('content-range'),
          firstBytesHex: Buffer.from(firstChunk.value || []).subarray(0, 16).toString('hex'),
        },
      };
    }
    console.log(JSON.stringify({
      pageInfo,
      player: pageInfo.players[0],
      seasons: playerInfo.seasons,
      episodesBySeason: Object.fromEntries([...playerInfo.episodesBySeason].map(
        ([season, episodes]) => [season, {
          count: episodes.length,
          first: episodes[0]?.label,
          last: episodes.at(-1)?.label,
        }],
      )),
      voicesBySeason: Object.fromEntries(playerInfo.voicesBySeason),
      ...(resolvedMedia ? { resolvedMedia } : {}),
    }, null, 2));
  } else {
    console.log(JSON.stringify({
      url: page.url(),
      title: await page.title(),
      body: (await page.locator('body').innerText()).slice(0, 20_000),
      frames: page.frames().map((frame) => ({ name: frame.name(), url: frame.url() })),
    }, null, 2));
  }
} finally {
  await context.close();
}
