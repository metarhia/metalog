'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { Logger } = require('..');

const LINES = 1_000_000;

const main = async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'metalog-bench-'));
  const logger = await Logger.create({
    path: dir,
    workerId: 3,
    flushInterval: 3000,
    writeBuffer: 64 * 1024,
    keepDays: 5,
    toStdout: [],
    home: process.cwd(),
  });
  const begin = process.hrtime.bigint();
  for (let i = 0; i < LINES; i++) {
    logger.console.info(`Write line ${i}`);
  }
  await logger.close();
  const elapsedMs = Number(process.hrtime.bigint() - begin) / 1e6;
  const [fileName] = fs.readdirSync(dir);
  const body = fs.readFileSync(path.join(dir, fileName), 'utf8');
  const written = body.split('\n').length - 1;
  if (written !== LINES) throw new Error(`Lost lines: ${LINES - written}`);
  console.log({ lines: LINES, elapsedMs: Math.round(elapsedMs) });
  fs.rmSync(dir, { recursive: true, force: true });
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
