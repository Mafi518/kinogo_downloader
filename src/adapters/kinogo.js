import { AD_TIMEOUT_MS, RESOLVE_TIMEOUT_MS } from '../constants.js';
import { normalizeLabel, parseNumber, sleep, uniqueBy } from '../utils.js';

const CONTROL_SELECTORS = [
  'select',
  'button',
  '[role="button"]',
  '[role="combobox"]',
  '[class*="select"]',
  '[class*="dropdown"]',
].join(',');

const OPTION_SELECTORS = [
  '[role="option"]',
  'option',
  'li',
  '[class*="option"]',
  '[class*="menu"] button',
  '[class*="dropdown"] button',
  '[class*="dropdown"] a',
  '[class*="item"]',
].join(',');

const MEDIA_URL = /(?:\.m3u8|\.mp4|\.mkv|\.webm)(?:$|[?#])/i;
const MEDIA_CONTENT_TYPE = /(?:video\/|application\/(?:x-mpegurl|vnd\.apple\.mpegurl))/i;

export class KinogoAdapter {
  constructor(page, { logger, status }) {
    this.page = page;
    this.context = page.context();
    this.logger = logger;
    this.status = status;
    this.playerFrame = null;
    this.selected = {};
  }

  // Сбрасывает выбранные значения и кэш фрейма — нужно после перезагрузки
  // страницы, чтобы адаптер заново выбрал плеер/сезон/серию.
  reset() {
    this.playerFrame = null;
    this.selected = {};
  }

  async inspectPage() {
    const title = await this.#readTitle();
    const players = await this.#listPlayers();
    this.logger.info('Page inspected', { title, players });
    return { title, players };
  }

  async inspectPlayer(player) {
    await this.selectPlayer(player);
    const playlistResult = await this.#inspectPlaylistGroups(player);
    if (playlistResult) return playlistResult;
    const seasons = await this.#listControlOptions('season');
    const normalizedSeasons = seasons.length > 0
      ? seasons.map(toNumberedOption)
      : [{ label: 'Сезон 1', value: 1 }];

    const episodesBySeason = new Map();
    const voicesBySeason = new Map();
    for (const season of normalizedSeasons) {
      if (seasons.length > 0) {
        if (season.value !== normalizedSeasons[0].value) {
          await this.#selectControlOption('season', normalizedSeasons[0].label);
        }
        await this.#selectControlOption('season', season.label);
      }
      const episodes = await this.#listControlOptions('episode');
      episodesBySeason.set(
        season.value,
        episodes.length > 0
          ? episodes.map(toNumberedOption)
          : [{ label: 'Серия 1', value: 1 }],
      );
      const seasonVoices = await this.#listControlOptions('voice');
      voicesBySeason.set(
        season.value,
        seasonVoices.length > 0
          ? seasonVoices.map((label) => ({ label, value: label }))
          : [{ label: 'Озвучка плеера по умолчанию', value: null }],
      );
    }

    if (normalizedSeasons.length > 0 && seasons.length > 0) {
      await this.#selectControlOption('season', normalizedSeasons[0].label);
    }
    const voices = uniqueBy([...voicesBySeason.values()].flat(), (item) => item.label.toLowerCase());
    const result = {
      seasons: normalizedSeasons,
      episodesBySeason,
      voicesBySeason,
      voices,
    };
    this.logger.info('Player inspected', {
      player,
      seasons: result.seasons,
      episodesBySeason: Object.fromEntries(result.episodesBySeason),
      voicesBySeason: Object.fromEntries(result.voicesBySeason),
      voices: result.voices,
    });
    return result;
  }

  async #inspectPlaylistGroups(player) {
    const frame = await this.#findPlayerFrame();
    const titles = frame.locator('.playlist-group > button.playlist-title');
    if (await titles.count() < 3) return null;

    const seasonLabels = (await titles.nth(0).locator('xpath=..').locator('.playlist-dropdown button').allTextContents())
      .map(normalizeLabel)
      .filter((label) => optionMatchesKind(label, 'season'));
    if (seasonLabels.length === 0) return null;

    const seasons = seasonLabels.map(toNumberedOption);
    const episodesBySeason = new Map();
    const voicesBySeason = new Map();
    for (const season of seasons) {
      const currentSeason = normalizeLabel(await titles.nth(0).innerText());
      if (currentSeason.toLowerCase() !== season.label.toLowerCase()) {
        await titles.nth(0).click();
        const option = await findExactTextInLocator(
          titles.nth(0).locator('xpath=..').locator('.playlist-dropdown button'),
          season.label,
        );
        if (!option) throw new Error(`Сезон «${season.label}» отсутствует в playlist-dropdown.`);
        await option.evaluate((element) => element.click());
        await frame.page().waitForTimeout(500);
      }

      const episodes = await readPlaylistGroup(frame, 1, 'episode');
      const voices = await readPlaylistGroup(frame, 2, 'voice');
      episodesBySeason.set(
        season.value,
        episodes.length > 0 ? episodes.map(toNumberedOption) : [{ label: 'Серия 1', value: 1 }],
      );
      voicesBySeason.set(
        season.value,
        voices.length > 0
          ? voices.map((label) => ({ label, value: label }))
          : [{ label: 'Озвучка плеера по умолчанию', value: null }],
      );
    }

    if (normalizeLabel(await titles.nth(0).innerText()) !== seasonLabels[0]) {
      await titles.nth(0).click();
      const first = await findExactTextInLocator(
        titles.nth(0).locator('xpath=..').locator('.playlist-dropdown button'),
        seasonLabels[0],
      );
      await first?.evaluate((element) => element.click());
      await frame.page().waitForTimeout(500);
    }
    this.selected.season = 1;
    this.selected.voice = null;

    const result = {
      seasons,
      episodesBySeason,
      voicesBySeason,
      voices: uniqueBy([...voicesBySeason.values()].flat(), (item) => item.label.toLowerCase()),
    };
    this.logger.info('Player inspected', {
      player,
      strategy: 'playlist-groups',
      seasons: result.seasons,
      episodesBySeason: Object.fromEntries(result.episodesBySeason),
      voicesBySeason: Object.fromEntries(result.voicesBySeason),
      voices: result.voices,
    });
    return result;
  }

  async selectPlayer(player) {
    if (this.selected.player === player.label) return;
    this.status(`Выбираю ${player.label}…`);
    if (player.value === 'default') {
      this.playerFrame = await this.#findPlayerFrame();
      this.selected = { player: player.label };
      return;
    }
    const locator = await findVisibleTextLocator(this.page.mainFrame(), player.label, {
      exact: true,
      selectors: 'button,[role="tab"],[role="button"],a,div,span,li',
    });
    if (!locator) throw new Error(`Не удалось найти вкладку «${player.label}».`);
    // На kinogo активная вкладка может оставлять iframe только с data-src до
    // первого клика/прокрутки. Force-click вызывает штатный обработчик вкладки
    // и одновременно не зависит от перекрывающей sticky-шапки.
    await locator.click({ force: true });
    await this.page.waitForTimeout(2_000);
    this.playerFrame = null;
    this.playerFrame = await this.#findPlayerFrame();
    this.selected = { player: player.label };
  }

  async prepareVoice(voice) {
    if (!voice || this.selected.voice === voice) return;
    this.status(`Выбираю озвучку «${voice}». Рекламный ролик будет воспроизведён без звука…`);
    await this.#selectControlOption('voice', voice);
    this.selected.voice = voice;
    await this.#waitForDownloadControl();
  }

  async resolveEpisode({ season, episode, voice, quality, rejectUrls = new Set() }) {
    this.status(`Открываю сезон ${season}, серию ${episode}…`);
    // Меню скачивания предыдущей серии остаётся раскрытым, и его контейнер
    // `.download` перекрывает переключатели серий, перехватывая клики. На время
    // переключения гасим перехват через pointer-events: none и обязательно
    // возвращаем обратно, чтобы не сломать клик по самой кнопке скачивания.
    const restoreOverlay = await this.#suppressDownloadOverlay();
    try {
      await this.#selectByNumber('season', season);
      await this.#selectByNumber('episode', episode);
      await this.prepareVoice(voice);
    } finally {
      await restoreOverlay();
    }

    const frame = await this.#findPlayerFrame();
    const observed = [];
    const onResponse = (response) => {
      const contentType = response.headers()['content-type'] || '';
      if (MEDIA_URL.test(response.url()) || MEDIA_CONTENT_TYPE.test(contentType)) {
        observed.push({ url: response.url(), contentType, source: 'network' });
      }
    };
    this.context.on('response', onResponse);
    let openedPage = null;
    let removeHiddenLandingFrame = async () => {};

    try {
      let downloadControl = await waitForTextControl(frame, /скачать|download/i, AD_TIMEOUT_MS);
      if (!downloadControl) {
        throw new Error('Кнопка скачивания не появилась после ожидания рекламы.');
      }
      // В PlayerJS обработчик кнопки загрузки привязан к pointer-событию
      // прозрачной hit-area, поэтому программный HTMLElement.click() меню не
      // открывает. Playwright-клик воспроизводит полный цикл указателя.
      const nativeQualityButtons = frame.locator('.download-content button');
      const isPlayerJsDownload = await downloadControl.evaluate((element) =>
        Boolean(element.closest('[id$="_control_pl-download"]')),
      ).catch(() => false);
      let nativeQualityLabels = [];
      let nativeQualityMenuVisible = false;
      if (isPlayerJsDownload) {
        const readNativeQualityLabels = async () =>
          (await nativeQualityButtons.allInnerTexts().catch(() => []))
            .map(normalizeLabel)
            .filter((label) => optionMatchesKind(label, 'quality'));
        for (let attempt = 0; attempt < 3 && nativeQualityLabels.length === 0; attempt += 1) {
          // PlayerJS нередко заранее создаёт кнопки качества, но оставляет
          // контейнер скрытым после программного переключения серии. Их
          // обработчики уже рабочие, поэтому видимость меню не является
          // признаком готовности и не должна давать ложную ошибку.
          nativeQualityLabels = await readNativeQualityLabels();
          nativeQualityMenuVisible = await nativeQualityButtons.first().isVisible().catch(() => false);
          if (nativeQualityLabels.length > 0) break;
          if (!nativeQualityMenuVisible) {
            downloadControl = await waitForTextControl(frame, /скачать|download/i, 5_000) || downloadControl;
            await downloadControl.hover({ force: true }).catch(() => {});
            await downloadControl.click({ force: true, timeout: 5_000 });
          }
          nativeQualityMenuVisible = nativeQualityMenuVisible
            || await nativeQualityButtons.first().waitFor({ state: 'visible', timeout: 3_000 })
            .then(() => true)
            .catch(() => false);
          nativeQualityLabels = await readNativeQualityLabels();
        }
      } else {
        await downloadControl.evaluate((element) => element.click());
        await frame.page().waitForTimeout(500);
      }
      this.logger.debug('Download quality menu inspected', {
        nativeQualityLabels,
        nativeQualityMenuVisible,
        nativeQualityButtonCount: await nativeQualityButtons.count().catch(() => 0),
      });
      if (isPlayerJsDownload && nativeQualityLabels.length === 0) {
        // Меню PlayerJS не раскрылось (видео ещё не готово). Не берём мусорные
        // варианты из общего DOM, а бросаем ошибку — сработает ретрай.
        throw new Error('Меню выбора качества не открылось (плеер ещё не готов).');
      }
      const qualityOptions = nativeQualityLabels.length > 0
        ? nativeQualityLabels
        : await collectVisibleOptions(frame, 'quality');
      const selectedQuality = chooseQuality(qualityOptions, quality);
      if (!selectedQuality) {
        throw new Error(
          `Качество «${quality}» не найдено. Доступно: ${qualityOptions.join(', ') || 'не определено'}`,
        );
      }
      this.status(`Выбираю качество ${selectedQuality}…`);

      await drainSuppressedPopupUrls(frame);
      const pagesBefore = new Set(this.context.pages());
      const downloadPromise = this.context.waitForEvent('page', { timeout: 2_000 }).catch(() => null);
      // Ответы, полученные при открытии меню, могут содержать поток обычного
      // воспроизведения. После выбора качества нас интересует только трафик,
      // вызванный самим пунктом загрузки.
      observed.length = 0;
      let nativeQualityOption = await findExactTextInLocator(
        nativeQualityButtons,
        selectedQuality,
      );
      if (!nativeQualityOption && isPlayerJsDownload) {
        await downloadControl.click({ force: true }).catch(() => {});
        await nativeQualityButtons.first().waitFor({ state: 'visible', timeout: 2_000 }).catch(() => {});
        nativeQualityOption = await findExactTextInLocator(nativeQualityButtons, selectedQuality);
      }
      if (nativeQualityOption) {
        await nativeQualityOption.evaluate((element) => element.click());
      } else {
        await clickVisibleOption(frame, selectedQuality);
      }
      const suppressedPopups = await waitForSuppressedPopupUrls(frame);
      if (suppressedPopups.length > 0) {
        this.logger.debug('Download popup suppressed', { popups: suppressedPopups });
        observed.push(...suppressedPopups.map(({ url, source }) => ({
          url,
          contentType: '',
          source: `suppressed-${source}`,
        })));
        const landingPage = suppressedPopups.find(({ url }) => !MEDIA_URL.test(url));
        if (landingPage) {
          removeHiddenLandingFrame = await loadUrlInHiddenFrame(this.page, landingPage.url);
        }
      } else {
        openedPage = await downloadPromise;
      }
      const targetPage = openedPage || this.context.pages().find((page) => !pagesBefore.has(page)) || this.page;
      if (openedPage) await openedPage.waitForLoadState('domcontentloaded', { timeout: 60_000 }).catch(() => {});

      const media = await resolveMediaFromPage(targetPage, observed, {
        timeout: RESOLVE_TIMEOUT_MS,
        logger: this.logger,
        status: this.status,
        rejectUrls,
      });
      const referer = openedPage?.url() || suppressedPopups.at(-1)?.url || targetPage.url();
      return {
        ...media,
        headers: await this.#downloadHeaders(media.url, referer),
        quality: selectedQuality,
      };
    } finally {
      if (openedPage && openedPage !== this.page) await openedPage.close().catch(() => {});
      await removeHiddenLandingFrame();
      this.context.off('response', onResponse);
    }
  }

  async #readTitle() {
    const candidates = [
      () => this.page.locator('h1').first().innerText({ timeout: 3_000 }),
      () => this.page.locator('meta[property="og:title"]').getAttribute('content'),
      () => this.page.title(),
    ];
    for (const candidate of candidates) {
      const value = normalizeLabel(await candidate().catch(() => ''));
      if (value && !/kinogo|смотреть онлайн/i.test(value)) return value;
      if (value && candidate === candidates.at(-1)) return value.replace(/\s*[-—|].*$/u, '');
    }
    return 'Видео';
  }

  async #listPlayers() {
    const texts = await collectVisibleTexts(this.page.mainFrame(), {
      selectors: 'button,[role="tab"],[role="button"],a,div,span,li',
      filter: (text) => /^(?:смотреть онлайн|плеер\s*\d+)$/i.test(text),
    });
    const unique = uniqueBy(texts, (text) => text.toLowerCase());
    if (unique.length === 0) return [{ label: 'Плеер по умолчанию', value: 'default' }];
    return unique.map((label, index) => ({ label, value: `player-${index + 1}` }));
  }

  async #findPlayerFrame() {
    if (this.playerFrame && this.page.frames().includes(this.playerFrame)) {
      const [season, episode, voice] = await Promise.all([
        findControl(this.playerFrame, 'season'),
        findControl(this.playerFrame, 'episode'),
        findControl(this.playerFrame, 'voice'),
      ]);
      if (season || episode || voice) return this.playerFrame;
    }
    const started = Date.now();
    let best = this.page.mainFrame();
    let bestScore = -1;
    do {
      best = this.page.mainFrame();
      bestScore = -1;
      for (const frame of this.page.frames()) {
        const [season, episode, voice, download] = await Promise.all([
          findControl(frame, 'season'),
          findControl(frame, 'episode'),
          findControl(frame, 'voice'),
          findTextControl(frame, /скачать|download/i),
        ]);
        const isRemoteChild = frame !== this.page.mainFrame()
          && !/^(?:about:blank)?$/.test(frame.url());
        const score = (season ? 5 : 0)
          + (episode ? 5 : 0)
          + (voice ? 4 : 0)
          + (download ? 2 : 0)
          + (isRemoteChild ? 1 : 0);
        if (score > bestScore) {
          best = frame;
          bestScore = score;
        }
      }
      if (bestScore >= 5 || Date.now() - started >= 10_000) break;
      await sleep(500);
    } while (true);
    this.logger.debug('Player frame selected', { url: best.url(), score: bestScore });
    return best;
  }

  async #listControlOptions(kind) {
    const frame = await this.#findPlayerFrame();
    const control = await findControl(frame, kind);
    if (!control) return [];
    const tag = await control.evaluate((element) => element.tagName.toLowerCase());
    if (tag === 'select') {
      const values = await control.locator('option').allTextContents();
      return values.map(normalizeLabel).filter((text) => optionMatchesKind(text, kind));
    }
    const playlistOptions = await collectPlaylistDropdownOptions(control, kind);
    if (playlistOptions.length > 0) {
      this.logger.debug('Control options collected', {
        kind,
        count: playlistOptions.length,
        options: playlistOptions,
        strategy: 'playlist-dropdown',
      });
      return playlistOptions;
    }
    const className = await control.getAttribute('class');
    if (/playlist-title/i.test(className || '')) {
      const frameElement = await frame.frameElement().catch(() => null);
      await frameElement?.scrollIntoViewIfNeeded().catch(() => {});
      await control.click({ timeout: 8_000 });
      await frame.page().waitForTimeout(300);
      const lazyPlaylistOptions = await collectPlaylistDropdownOptions(control, kind);
      if (lazyPlaylistOptions.length > 0) {
        this.logger.debug('Control options collected', {
          kind,
          count: lazyPlaylistOptions.length,
          options: lazyPlaylistOptions,
          strategy: 'lazy-playlist-dropdown',
        });
        await control.press('Escape').catch(() => {});
        return lazyPlaylistOptions;
      }
    }
    await control.evaluate((element) => element.click());
    await frame.page().waitForTimeout(350);
    const options = await collectStableOptions(frame, kind);
    this.logger.debug('Control options collected', { kind, count: options.length, options });
    if (kind === 'episode' && options.length <= 1) {
      const diagnostics = await frame.locator('select,option,button,[role],[class*="select"],[class*="option"],[class*="item"],[class*="menu"],li').evaluateAll(
        (elements) => elements.map((element) => ({
          tag: element.tagName,
          className: String(element.className || ''),
          role: element.getAttribute('role'),
          text: String(element.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 160),
          display: getComputedStyle(element).display,
          visibility: getComputedStyle(element).visibility,
          rect: [element.getBoundingClientRect().width, element.getBoundingClientRect().height],
        })).filter((item) => item.text && /сер|эпиз|episode|\d/i.test(item.text)).slice(0, 120),
      ).catch(() => []);
      this.logger.debug('Sparse episode list diagnostics', { diagnostics });
    }
    await control.press('Escape').catch(() => {});
    return options;
  }

  async #selectByNumber(kind, number) {
    if (this.selected[kind] === number) return;
    const force = !Object.hasOwn(this.selected, kind);
    const options = await this.#listControlOptions(kind);
    if (options.length === 0 && number === 1) {
      this.selected[kind] = number;
      return;
    }
    const option = options.find((label) => parseNumber(label) === number);
    if (!option) throw new Error(`${kind === 'season' ? 'Сезон' : 'Серия'} ${number} не найдена.`);
    if (kind === 'season' && number !== 1 && this.selected.season && this.selected.season !== 1) {
      const firstSeason = options.find((label) => parseNumber(label) === 1);
      if (firstSeason) await this.#selectControlOption('season', firstSeason);
    }
    await this.#selectControlOption(kind, option, { force });
    this.selected[kind] = number;
  }

  async #selectControlOption(kind, label, { force = false } = {}) {
    const frame = await this.#findPlayerFrame();
    const control = await findControl(frame, kind);
    if (!control) {
      if ((kind === 'season' || kind === 'episode') && parseNumber(label) === 1) return;
      throw new Error(`Не найден переключатель: ${kind}.`);
    }
    const currentLabel = normalizeLabel(await control.innerText().catch(() => ''));
    if (!force && currentLabel.toLowerCase() === normalizeLabel(label).toLowerCase()) {
      this.logger.debug('Control already has requested value', { kind, label });
      return;
    }
    if (force && currentLabel.toLowerCase() === normalizeLabel(label).toLowerCase()) {
      this.logger.debug('Reapplying persisted control value', { kind, label });
    }
    const tag = await control.evaluate((element) => element.tagName.toLowerCase());
    if (tag === 'select') {
      await control.selectOption({ label });
    } else {
      const playlistOptions = await collectPlaylistDropdownOptions(control, kind);
      if (playlistOptions.length > 0) {
        const frameElement = await frame.frameElement().catch(() => null);
        await frameElement?.scrollIntoViewIfNeeded().catch(() => {});
        // Открываем список настоящим кликом (нужен для инициализации меню).
        // Если оверлей всё же перехватил его — не падаем, а выбираем пункт
        // напрямую его же обработчиком (он срабатывает и без раскрытия).
        try {
          await control.click({ timeout: 8_000 });
          await frame.page().waitForTimeout(200);
        } catch (error) {
          this.logger.debug('Playlist title click intercepted; selecting option directly', {
            kind,
            label,
            error: error.message.split('\n')[0],
          });
        }
        const playlistOption = control.locator('xpath=..').locator('.playlist-dropdown button').filter({
          hasText: label,
        });
        const exactPlaylistOption = await findExactTextInLocator(playlistOption, label);
        if (!exactPlaylistOption) throw new Error(`Пункт «${label}» отсутствует в playlist-dropdown.`);
        // Invoking the exact option handler avoids overlapping dropdown hit-boxes.
        await exactPlaylistOption.evaluate((element) => element.click());
      } else {
        await control.evaluate((element) => element.click());
        await frame.page().waitForTimeout(300);
        await clickVisibleOption(frame, label);
      }
    }
    await frame.page().waitForTimeout(800);
    this.playerFrame = await this.#findPlayerFrame();
    if (kind === 'season') this.selected.voice = null;
    const currentControl = await findControl(this.playerFrame, kind);
    this.logger.debug('Control option selected', {
      kind,
      requested: label,
      current: normalizeLabel(await currentControl?.innerText().catch(() => '')),
    });
  }

  async #suppressDownloadOverlay() {
    const suppressed = await this.#setDownloadOverlayPointerEvents('none');
    if (suppressed > 0) this.logger.debug('Download overlay pointer-events disabled', { suppressed });
    return () => this.#setDownloadOverlayPointerEvents('');
  }

  async #setDownloadOverlayPointerEvents(value) {
    const frame = await this.#findPlayerFrame();
    const targets = frame === this.page.mainFrame()
      ? [frame]
      : [frame, this.page.mainFrame()];
    let count = 0;
    for (const target of targets) {
      count += await target.locator('.download, .download-content').evaluateAll(
        (elements, pointerEvents) => {
          for (const element of elements) element.style.pointerEvents = pointerEvents;
          return elements.length;
        },
        value,
      ).catch(() => 0);
    }
    return count;
  }

  async #waitForDownloadControl() {
    const started = Date.now();
    let lastReport = 0;
    while (Date.now() - started < AD_TIMEOUT_MS) {
      const frame = await this.#findPlayerFrame();
      const control = await findTextControl(frame, /скачать|download/i);
      if (control && await isEnabled(control)) return control;
      const elapsed = Date.now() - started;
      if (elapsed - lastReport >= 5_000) {
        lastReport = elapsed;
        this.status(`Жду завершения рекламы без звука… ${Math.floor(elapsed / 1000)} сек.`);
      }
      await sleep(1_000);
    }
    throw new Error('Реклама или блокировка плеера не завершилась за 12 минут.');
  }

  async #downloadHeaders(url, referer) {
    const cookies = await this.context.cookies(url).catch(() => []);
    return {
      'user-agent': await this.page.evaluate(() => navigator.userAgent),
      referer,
      cookie: cookies.map(({ name, value }) => `${name}=${value}`).join('; '),
    };
  }
}

async function findControl(frame, kind) {
  const patterns = {
    season: /^\s*сезон\s*\d*/i,
    episode: /^\s*серия\s*\d*/i,
    voice: /озвуч|дубляж|перевод|субтитр/i,
  };
  const pattern = patterns[kind];
  if (!pattern) return null;
  const locator = frame.locator(CONTROL_SELECTORS);
  const count = Math.min(await locator.count(), 500);
  const matches = [];
  for (let index = 0; index < count; index += 1) {
    const candidate = locator.nth(index);
    if (!await candidate.isVisible().catch(() => false)) continue;
    const text = normalizeLabel(await candidate.innerText().catch(() => ''));
    if (!pattern.test(text)) continue;
    const box = await candidate.boundingBox().catch(() => null);
    if (!box || box.height > 120 || box.width > 900) continue;
    matches.push({ candidate, size: text.length + box.width / 1000 });
  }
  matches.sort((a, b) => a.size - b.size);
  if (matches[0]?.candidate) return matches[0].candidate;
  if (kind === 'voice') {
    const playlistTitles = frame.locator('.playlist-group > button.playlist-title');
    if (await playlistTitles.count() >= 3) return playlistTitles.nth(2);
  }
  return null;
}

async function collectVisibleOptions(frame, kind) {
  let texts = await collectVisibleTexts(frame, {
    selectors: OPTION_SELECTORS,
    filter: (text) => optionMatchesKind(text, kind),
  });
  if (texts.length === 0) {
    texts = await collectVisibleTexts(frame, {
      selectors: 'button,[role="button"],a,div,span,pjsdiv,noindex',
      filter: (text) => optionMatchesKind(text, kind),
      maxArea: 300_000,
    });
  }
  return uniqueBy(texts, (text) => text.toLowerCase());
}

async function collectPlaylistDropdownOptions(control, kind) {
  const values = await control.locator('xpath=..').locator('.playlist-dropdown button').allTextContents().catch(() => []);
  return uniqueBy(
    values.map(normalizeLabel).filter((text) => optionMatchesKind(text, kind)),
    (text) => text.toLowerCase(),
  );
}

async function readPlaylistGroup(frame, index, kind) {
  const title = frame.locator('.playlist-group > button.playlist-title').nth(index);
  const dropdown = title.locator('xpath=..').locator('.playlist-dropdown button');
  let values = await dropdown.allTextContents();
  if (values.length === 0) {
    await title.click();
    await frame.page().waitForTimeout(250);
    values = await dropdown.allTextContents();
    await title.press('Escape').catch(() => {});
  }
  return uniqueBy(
    values.map(normalizeLabel).filter((text) => optionMatchesKind(text, kind)),
    (text) => text.toLowerCase(),
  );
}

async function findExactTextInLocator(locator, label) {
  const expected = normalizeLabel(label).toLowerCase().replace(/\s+/g, '');
  const count = Math.min(await locator.count(), 500);
  for (let index = 0; index < count; index += 1) {
    const candidate = locator.nth(index);
    const text = normalizeLabel(await candidate.textContent().catch(() => ''))
      .toLowerCase()
      .replace(/\s+/g, '');
    if (text === expected) return candidate;
  }
  return null;
}

async function collectStableOptions(frame, kind) {
  const started = Date.now();
  let best = [];
  let lastChange = started;
  while (Date.now() - started < 6_000) {
    const current = await collectVisibleOptions(frame, kind);
    if (current.length > best.length) {
      best = current;
      lastChange = Date.now();
    }
    if (Date.now() - started >= 2_000 && Date.now() - lastChange >= 1_500) break;
    await sleep(250);
  }
  return best;
}

function optionMatchesKind(text, kind) {
  if (!text || text.length > 120) return false;
  if (kind === 'season') return /^сезон\s*\d+$/i.test(text);
  if (kind === 'episode') return /^серия\s*\d+(?:\s*[-–—]\s*\d+)?$/i.test(text);
  if (kind === 'quality') return /(?:2160|1440|1080|720|480|360)p|(?:full\s*)?hd|4k/i.test(text);
  if (kind === 'voice') {
    return !/сезон|серия|скачать|download|плеер|трейлер|(?:2160|1440|1080|720|480|360)p|full\s*hd/i.test(text)
      && text.length >= 2;
  }
  return true;
}

async function collectVisibleTexts(frame, { selectors, filter, maxArea = 600_000 }) {
  const locator = frame.locator(selectors);
  const count = Math.min(await locator.count(), 1_000);
  const values = [];
  for (let index = 0; index < count; index += 1) {
    const candidate = locator.nth(index);
    if (!await candidate.isVisible().catch(() => false)) continue;
    const text = normalizeLabel(await candidate.innerText().catch(() => ''));
    if (!filter(text)) continue;
    const box = await candidate.boundingBox().catch(() => null);
    if (!box || box.width * box.height > maxArea) continue;
    values.push(text);
  }
  return values;
}

async function clickVisibleOption(frame, label) {
  const option = await findVisibleTextLocator(frame, label, {
    exact: true,
    selectors: `${OPTION_SELECTORS},button,[role="button"],a,div,span,pjsdiv,noindex`,
  });
  if (!option) throw new Error(`Пункт «${label}» не найден после открытия списка.`);
  await option.evaluate((element) => element.click());
}

async function findVisibleTextLocator(frame, text, { exact, selectors }) {
  const locator = frame.locator(selectors).filter({ hasText: text });
  const count = Math.min(await locator.count(), 500);
  const matches = [];
  for (let index = 0; index < count; index += 1) {
    const candidate = locator.nth(index);
    if (!await candidate.isVisible().catch(() => false)) continue;
    const value = normalizeLabel(await candidate.innerText().catch(() => ''));
    if (exact && value.toLowerCase() !== normalizeLabel(text).toLowerCase()) continue;
    const box = await candidate.boundingBox().catch(() => null);
    if (!box) continue;
    matches.push({ candidate, area: box.width * box.height });
  }
  matches.sort((a, b) => a.area - b.area);
  return matches[0]?.candidate || null;
}

async function findTextControl(frame, pattern) {
  if (pattern.test('Скачать Download')) {
    const playerDownload = frame
      .locator('[id$="_control_pl-download"]')
      .locator(':scope > pjsdiv[style*="cursor: pointer"]')
      .first();
    if (await playerDownload.isVisible().catch(() => false)) return playerDownload;
  }
  const locator = frame.locator('button,[role="button"],a,[aria-label],[title]');
  const count = Math.min(await locator.count(), 500);
  for (let index = 0; index < count; index += 1) {
    const candidate = locator.nth(index);
    if (!await candidate.isVisible().catch(() => false)) continue;
    const value = [
      await candidate.innerText().catch(() => ''),
      await candidate.getAttribute('aria-label').catch(() => ''),
      await candidate.getAttribute('title').catch(() => ''),
    ].join(' ');
    if (pattern.test(value)) return candidate;
  }
  return null;
}

async function waitForTextControl(frame, pattern, timeout) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const control = await findTextControl(frame, pattern);
    if (control && await isEnabled(control)) return control;
    await sleep(500);
  }
  return null;
}

async function drainSuppressedPopupUrls(frame) {
  return frame.evaluate(() => globalThis.__kinogoDrainSuppressedPopups?.() || []).catch(() => []);
}

async function waitForSuppressedPopupUrls(frame, timeout = 500) {
  const started = Date.now();
  do {
    const popups = await drainSuppressedPopupUrls(frame);
    if (popups.length > 0) return popups;
    await sleep(25);
  } while (Date.now() - started < timeout);
  return [];
}

async function loadUrlInHiddenFrame(page, url) {
  const marker = `kinogo-landing-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  await page.evaluate(({ source, id }) => {
    const iframe = document.createElement('iframe');
    iframe.dataset.kinogoLanding = id;
    iframe.hidden = true;
    iframe.src = source;
    document.documentElement.append(iframe);
  }, { source: url, id: marker });
  return async () => {
    await page.locator(`iframe[data-kinogo-landing="${marker}"]`).evaluate((iframe) => iframe.remove()).catch(() => {});
  };
}

async function isEnabled(locator) {
  if (!await locator.isEnabled().catch(() => true)) return false;
  const disabled = await locator.getAttribute('aria-disabled').catch(() => null);
  return disabled !== 'true';
}

function toNumberedOption(label) {
  const numbers = [...String(label).matchAll(/\d+/g)].map((match) => Number(match[0]));
  return {
    label,
    value: numbers[0] || 1,
    ...(numbers.length > 1 ? { end: numbers[1] } : {}),
  };
}

export function chooseQuality(options, preferred) {
  if (options.length === 0) return null;
  const wanted = normalizeLabel(preferred).toLowerCase().replace(/\s+/g, '');
  const exact = options.find((option) => option.toLowerCase().replace(/\s+/g, '') === wanted);
  if (exact) return exact;
  const preferredHeight = parseNumber(preferred, 1080);
  const sameHeight = options
    .filter((option) => parseNumber(option) === preferredHeight)
    .sort((a, b) => scoreQuality(b) - scoreQuality(a));
  if (sameHeight.length > 0) return sameHeight[0];
  return [...options].sort((a, b) => scoreQuality(b) - scoreQuality(a))[0];
}

function scoreQuality(label) {
  return parseNumber(label) * 10 + (/full\s*hd/i.test(label) ? 2 : /hd/i.test(label) ? 1 : 0);
}

async function resolveMediaFromPage(page, observed, { timeout, logger, status, rejectUrls = new Set() }) {
  const started = Date.now();
  let clickedLandingControl = false;
  const downloads = [];
  const onDownload = (download) => downloads.push(download);
  page.on('download', onDownload);
  const isFreshMedia = ({ url, contentType }) =>
    (MEDIA_URL.test(url) || MEDIA_CONTENT_TYPE.test(contentType || '')) && !rejectUrls.has(url);

  try {
    while (Date.now() - started < timeout) {
      const candidates = [
        ...observed,
        ...await domMediaCandidates(page),
        ...await performanceMediaCandidates(page),
      ];
      const candidate = candidates.find(isFreshMedia);
      if (candidate) {
        logger.info('Media URL resolved', candidate);
        return candidate;
      }
      if (downloads.length > 0) {
        const download = downloads[0];
        const url = download.url();
        await download.cancel().catch(() => {});
        if (!rejectUrls.has(url)) {
          logger.info('Browser download URL resolved', { url });
          return { url, contentType: '', source: 'browser-download' };
        }
      }

      if (!clickedLandingControl && page !== page.context().pages()[0]) {
        const control = await findTextControl(page.mainFrame(), /скачать|download|1080p|full\s*hd/i);
        if (control) {
          clickedLandingControl = true;
          await control.evaluate((element) => element.click()).catch(() => {});
        }
      }
      status(`Ищу прямой адрес видео на открывшейся странице… ${Math.floor((Date.now() - started) / 1000)} сек.`);
      await sleep(1_000);
    }
  } finally {
    page.off('download', onDownload);
  }
  throw new Error('Не удалось определить прямой MP4/HLS-адрес на странице загрузки.');
}

async function domMediaCandidates(page) {
  const candidates = [];
  for (const frame of page.frames()) {
    const values = await frame.locator('video[src],source[src],a[href]').evaluateAll((elements) =>
      elements.map((element) => ({
        url: element.src || element.href,
        contentType: element.type || '',
        source: 'dom',
      })),
    ).catch(() => []);
    candidates.push(...values);
  }
  if (MEDIA_URL.test(page.url())) candidates.push({ url: page.url(), contentType: '', source: 'page-url' });
  return candidates;
}

async function performanceMediaCandidates(page) {
  const candidates = [];
  for (const frame of page.frames()) {
    const values = await frame.evaluate(() => performance.getEntriesByType('resource').map((entry) => ({
      url: entry.name,
      contentType: '',
      source: 'performance',
    }))).catch(() => []);
    candidates.push(...values);
  }
  return candidates;
}
