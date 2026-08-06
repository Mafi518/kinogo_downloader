import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright-core';
import { CHALLENGE_PATTERNS, PAGE_TIMEOUT_MS } from './constants.js';
import { sleep } from './utils.js';

const CHROME_LOCATIONS = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);

export function findBrowserExecutable() {
  const found = CHROME_LOCATIONS.find((candidate) => fs.existsSync(candidate));
  if (!found) {
    throw new Error(
      'Chrome/Chromium не найден. Установите Google Chrome или задайте переменную CHROME_PATH.',
    );
  }
  return found;
}

export async function launchBrowser({ profileDir, headless, logger }) {
  const executablePath = findBrowserExecutable();
  const absoluteProfileDir = path.resolve(profileDir);
  await fs.promises.mkdir(absoluteProfileDir, { recursive: true });
  const background = process.platform === 'darwin' && !headless;
  logger.info('Launching browser', {
    executablePath,
    profileDir: absoluteProfileDir,
    headless,
    background,
  });

  const context = background
    ? await launchMacBrowserInBackground(executablePath, absoluteProfileDir)
    : await chromium.launchPersistentContext(absoluteProfileDir, {
      executablePath,
      headless,
      acceptDownloads: true,
      viewport: { width: 1440, height: 1000 },
      args: [
        '--mute-audio',
        '--autoplay-policy=no-user-gesture-required',
        '--disable-notifications',
      ],
    });

  await context.addInitScript(() => {
    const suppressedPopups = [];
    const capturePopupUrl = (value, source) => {
      if (!value) return;
      try {
        const url = new URL(String(value), document.baseURI).href;
        if (/^https?:/i.test(url)) suppressedPopups.push({ url, source });
      } catch {}
    };
    const createPopupProxy = (initialUrl) => {
      capturePopupUrl(initialUrl, 'window.open');
      const location = {
        assign: (url) => capturePopupUrl(url, 'popup.location.assign'),
        replace: (url) => capturePopupUrl(url, 'popup.location.replace'),
        get href() { return 'about:blank'; },
        set href(url) { capturePopupUrl(url, 'popup.location.href'); },
      };
      let proxy;
      const documentProxy = {
        body: {},
        close() {},
        open() {},
        write() {},
        writeln() {},
      };
      proxy = new Proxy({
        blur() {},
        close() {},
        closed: false,
        document: documentProxy,
        focus() {},
        location,
        opener: globalThis,
        postMessage() {},
      }, {
        get(target, property) {
          if (property === 'self' || property === 'top' || property === 'window') return proxy;
          return Reflect.get(target, property);
        },
        set(target, property, value) {
          if (property === 'location') {
            capturePopupUrl(value, 'popup.location');
            return true;
          }
          return Reflect.set(target, property, value);
        },
      });
      return proxy;
    };

    Object.defineProperty(globalThis, '__kinogoDrainSuppressedPopups', {
      configurable: false,
      value: () => suppressedPopups.splice(0),
      writable: false,
    });
    Object.defineProperty(globalThis, 'open', {
      configurable: false,
      value: (url) => createPopupProxy(url),
      writable: false,
    });
    document.addEventListener('click', (event) => {
      const anchor = event.target?.closest?.('a[href][target]');
      if (!anchor || anchor.target.toLowerCase() !== '_blank') return;
      capturePopupUrl(anchor.href, 'target-blank-link');
      event.preventDefault();
      event.stopImmediatePropagation();
    }, true);
    document.addEventListener('submit', (event) => {
      const form = event.target;
      if (!(form instanceof HTMLFormElement) || form.target.toLowerCase() !== '_blank') return;
      capturePopupUrl(form.action, 'target-blank-form');
      event.preventDefault();
      event.stopImmediatePropagation();
    }, true);

    const mute = (media) => {
      try {
        media.muted = true;
        media.volume = 0;
      } catch {}
    };

    const muteAll = () => {
      document.querySelectorAll('audio,video').forEach(mute);
    };

    document.addEventListener('DOMContentLoaded', () => {
      muteAll();
      new MutationObserver(muteAll).observe(document.documentElement, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ['muted', 'volume'],
      });
    });

    const NativeAudioContext = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (NativeAudioContext) {
      const MutedAudioContext = class extends NativeAudioContext {
        constructor(...args) {
          super(...args);
          this.suspend().catch(() => {});
        }
      };
      globalThis.AudioContext = MutedAudioContext;
      globalThis.webkitAudioContext = MutedAudioContext;
    }
  });

  context.on('page', (page) => installPageGuards(page, logger));
  for (const page of context.pages()) installPageGuards(page, logger);
  return context;
}

async function launchMacBrowserInBackground(executablePath, profileDir) {
  const appMatch = executablePath.match(/^(.+\.app)(?:\/|$)/);
  if (!appMatch) {
    throw new Error(`Не удалось определить macOS-приложение браузера: ${executablePath}`);
  }

  const endpointFile = path.join(profileDir, 'DevToolsActivePort');
  await fs.promises.rm(endpointFile, { force: true });
  const chromeArgs = [
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    '--window-size=1440,1000',
    '--mute-audio',
    '--autoplay-policy=no-user-gesture-required',
    '--disable-notifications',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--no-first-run',
    '--no-default-browser-check',
    '--password-store=basic',
    '--use-mock-keychain',
    'about:blank',
  ];

  await runOpenInBackground(appMatch[1], chromeArgs);
  const port = await waitForDevToolsPort(endpointFile);
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, {
    timeout: PAGE_TIMEOUT_MS,
  });
  const context = browser.contexts()[0];
  if (!context) {
    await browser.close().catch(() => {});
    throw new Error('Chrome запущен, но постоянный профиль браузера недоступен.');
  }
  if (context.pages().length === 0) {
    const session = await browser.newBrowserCDPSession();
    const pageCreated = context.waitForEvent('page', { timeout: PAGE_TIMEOUT_MS });
    await session.send('Target.createTarget', { url: 'about:blank', background: true });
    await pageCreated;
    await session.detach().catch(() => {});
  }

  // Для подключённого по CDP постоянного контекста закрываем весь отдельный
  // экземпляр Chrome тем же публичным методом, который ожидает вызывающий код.
  let closing;
  context.close = () => {
    if (!closing) {
      closing = (async () => {
        const disconnected = new Promise((resolve) => browser.once('disconnected', resolve));
        const session = await browser.newBrowserCDPSession().catch(() => null);
        await session?.send('Browser.close').catch(() => {});
        await Promise.race([disconnected, sleep(5_000)]);
        await browser.close().catch(() => {});
      })();
    }
    return closing;
  };
  return context;
}

async function runOpenInBackground(appPath, chromeArgs) {
  await new Promise((resolve, reject) => {
    const child = spawn('/usr/bin/open', ['-g', '-n', appPath, '--args', ...chromeArgs], {
      stdio: 'ignore',
    });
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`macOS не смогла запустить Chrome в фоне (код ${code}).`));
    });
  });
}

async function waitForDevToolsPort(endpointFile) {
  const started = Date.now();
  while (Date.now() - started < PAGE_TIMEOUT_MS) {
    const contents = await fs.promises.readFile(endpointFile, 'utf8').catch(() => '');
    const port = Number(contents.split(/\r?\n/, 1)[0]);
    if (Number.isInteger(port) && port > 0) return port;
    await sleep(100);
  }
  throw new Error('Chrome запущен, но интерфейс управления не ответил вовремя.');
}

function installPageGuards(page, logger) {
  page.on('console', (message) => {
    if (['warning', 'error'].includes(message.type())) {
      logger.debug('Browser console', { type: message.type(), text: message.text(), url: page.url() });
    }
  });
  page.on('pageerror', (error) => logger.debug('Browser page error', {
    error: error.message,
    url: page.url(),
  }));
  page.on('dialog', async (dialog) => {
    logger.warn('Browser dialog dismissed', { type: dialog.type(), message: dialog.message() });
    await dialog.dismiss().catch(() => {});
  });
}

export async function openAndWaitForContent(page, url, { logger, onChallenge }) {
  logger.info('Opening page', { url });
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: PAGE_TIMEOUT_MS });

  const started = Date.now();
  let challengeReported = false;
  while (Date.now() - started < 10 * 60_000) {
    const title = await page.title().catch(() => '');
    const body = await page.locator('body').innerText({ timeout: 3_000 }).catch(() => '');
    const challenged = CHALLENGE_PATTERNS.some((pattern) => pattern.test(`${title}\n${body}`));
    if (!challenged) {
      await page.waitForLoadState('domcontentloaded', { timeout: PAGE_TIMEOUT_MS }).catch(() => {});
      await page.waitForTimeout(2_000);
      logger.info('Target page is ready', { url: page.url(), title: await page.title() });
      return;
    }
    if (!challengeReported) {
      challengeReported = true;
      logger.warn('Browser challenge detected', { url: page.url(), title });
      onChallenge?.();
    }
    await sleep(1_000);
  }
  throw new Error('Проверка браузера не была завершена за 10 минут.');
}

export function defaultProfileForPlatform(baseDir) {
  return path.join(baseDir || os.homedir(), '.kinogo-downloader-profile');
}
