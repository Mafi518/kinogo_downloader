import fs from 'node:fs';
import path from 'node:path';

export async function createLogger(logDir) {
  await fs.promises.mkdir(logDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filePath = path.join(logDir, `run-${stamp}.jsonl`);
  const stream = fs.createWriteStream(filePath, { flags: 'a' });

  const write = (level, message, data = {}) => {
    stream.write(`${JSON.stringify({
      time: new Date().toISOString(),
      level,
      message,
      ...data,
    })}\n`);
  };

  return {
    filePath,
    debug: (message, data) => write('debug', message, data),
    info: (message, data) => write('info', message, data),
    warn: (message, data) => write('warn', message, data),
    error: (message, data) => write('error', message, data),
    close: () => new Promise((resolve) => stream.end(resolve)),
  };
}
