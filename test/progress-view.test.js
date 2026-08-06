import assert from 'node:assert/strict';
import test from 'node:test';
import {
  activeSeason,
  buildFrame,
  createProgressState,
  createProgressView,
  episodeDetail,
  episodeLabel,
  truncate,
} from '../src/progress-view.js';

function makeItems(seasons) {
  const items = [];
  for (const [season, count] of seasons) {
    for (let episode = 1; episode <= count; episode += 1) {
      items.push({ season, episode, title: 'Тестовый сериал' });
    }
  }
  return items;
}

function fakeStream({ columns = 80, rows = 24, isTTY = true } = {}) {
  const chunks = [];
  return {
    isTTY,
    columns,
    rows,
    chunks,
    write(text) {
      chunks.push(text);
      return true;
    },
    on() {},
    off() {},
    get text() {
      return chunks.join('');
    },
  };
}

function lineWidth(line) {
  return Array.from(line).length;
}

test('truncate никогда не превышает ширину и схлопывает переносы', () => {
  assert.equal(truncate('коротко', 20), 'коротко');
  assert.equal(lineWidth(truncate('а'.repeat(200), 30)), 30);
  assert.equal(truncate('Timeout\n  Call log:\n  waiting', 40), 'Timeout Call log: waiting');
});

test('кадр не выходит за границы терминала на большом сезоне', () => {
  const state = createProgressState(makeItems([[1, 120]]));
  state.status = 'Обновляю страницу для S1E7…';
  for (const [width, height] of [[80, 24], [40, 10], [200, 60], [30, 6]]) {
    const frame = buildFrame(state, { width, height });
    assert.ok(frame.length <= height - 1, `высота ${frame.length} > ${height - 1}`);
    for (const line of frame) {
      assert.ok(lineWidth(line) <= Math.min(width, 140), `ширина строки: ${line}`);
    }
  }
});

test('высота кадра не растёт по ходу загрузки', () => {
  const items = makeItems([[1, 40], [2, 40]]);
  const stream = fakeStream({ rows: 20, columns: 90 });
  const view = createProgressView(items, { stream, frameIntervalMs: 5 });
  const heights = new Set();
  for (const item of items) {
    view.state(item, 'resolving');
    view.state(item, 'downloading', { media: { quality: '1080p' } });
    for (const percent of [0, 33, 66, 100]) {
      view.progress(item, { downloaded: percent * 1e7, total: 1e9, percent });
      heights.add(view.frame().length);
    }
    view.state(item, 'completed', { value: {} });
    heights.add(view.frame().length);
  }
  view.stop();
  assert.ok(Math.max(...heights) <= 19, `максимальная высота ${Math.max(...heights)}`);
});

test('показывается только активный сезон, и он сменяется на следующий', () => {
  const items = makeItems([[1, 3], [2, 2]]);
  const stream = fakeStream({ isTTY: false });
  const view = createProgressView(items, { stream });

  let frame = view.frame();
  assert.equal(frame[0], 'Тестовый сериал');
  assert.ok(frame[1].startsWith('Сезон - 1'));
  assert.equal(frame.filter((line) => line.includes('Серия - ')).length, 3);

  for (const item of items.filter((item) => item.season === 1)) {
    view.state(item, 'completed', { value: {} });
  }
  frame = view.frame();
  assert.ok(frame[1].startsWith('Сезон - 2'), frame[1]);
  assert.equal(frame.filter((line) => line.includes('Серия - ')).length, 2);
  assert.ok(stream.text.includes('Сезон 1: готово 3 из 3'));
  view.stop();
});

test('статус живёт в одной строке и не накапливается', () => {
  const items = makeItems([[1, 2]]);
  const view = createProgressView(items, { stream: fakeStream({ isTTY: false }) });
  view.status('Первый статус');
  const first = view.frame();
  view.status('Второй статус');
  const second = view.frame();
  assert.equal(first.length, second.length);
  assert.equal(second.at(-1), '> Второй статус');
  view.stop();
});

test('многострочная ошибка не ломает кадр', () => {
  const items = makeItems([[1, 1]]);
  const view = createProgressView(items, { stream: fakeStream({ isTTY: false }) });
  view.state(items[0], 'failed', {
    error: new Error('Timeout 90000ms exceeded.\nCall log:\n  - waiting for selector\n  - retrying'),
  });
  const frame = view.frame();
  assert.equal(frame.length, 3);
  for (const line of frame) assert.ok(!line.includes('\n'));
  assert.ok(frame[2].includes('ошибка:'));
  view.stop();
});

test('без TTY не печатаются ANSI-последовательности', () => {
  const stream = fakeStream({ isTTY: false });
  const items = makeItems([[1, 2]]);
  const view = createProgressView(items, { stream });
  view.state(items[0], 'downloading', { media: { quality: '1080p' } });
  view.progress(items[0], { downloaded: 5e8, total: 1e9, percent: 50 });
  view.state(items[0], 'completed', { value: {} });
  view.stop();
  assert.ok(!/\u001B\[/.test(stream.text), stream.text);
});

test('в TTY кадр перерисовывается на месте и курсор возвращается', () => {
  const stream = fakeStream({ rows: 24, columns: 80 });
  const items = makeItems([[1, 3]]);
  const view = createProgressView(items, { stream });
  const firstFrame = stream.chunks.at(-1);
  const firstHeight = firstFrame.split('\n').length - 1;
  view.state(items[0], 'downloading', {});
  view.stop();
  const repaint = stream.chunks.find((chunk) => chunk.startsWith('\u001B['.concat(String(firstHeight), 'A')));
  assert.ok(repaint, `нет перерисовки на ${firstHeight} строк: ${JSON.stringify(stream.chunks)}`);
  assert.ok(stream.text.includes('\u001B[?25l'));
  assert.ok(stream.text.endsWith('\u001B[?25h'));
});

test('служебные форматтеры', () => {
  assert.equal(episodeLabel({ episode: 4 }), 'Серия - 4');
  assert.equal(episodeLabel({ episode: 4, episodeEnd: 5 }), 'Серия - 4-5');
  assert.equal(episodeDetail({ status: 'completed', skipped: true }), 'уже скачано');
  assert.equal(episodeDetail({ status: 'queued' }), 'в очереди');
  const state = createProgressState(makeItems([[1, 1], [2, 1]]));
  assert.equal(activeSeason(state), 1);
});
