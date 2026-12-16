'use strict';

const test = require('node:test');
const fsp = require('node:fs').promises;
const os = require('node:os');
const path = require('node:path');

const { Logger } = require('..');

test('rotation keeps a resolved path after cwd changes', async () => {
  const originalCwd = process.cwd();
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'metalog-cwd-'));
  const work = path.join(root, 'work');
  const away = path.join(root, 'away');
  await fsp.mkdir(work);
  await fsp.mkdir(away);

  const now = new Date();
  const oldDate = new Date(now.getTime() - 10 * 24 * 60 * 60 * 1000);
  const dateStr = oldDate.toISOString().split('T')[0];
  const oldFileName = `${dateStr}-W0.log`;

  let rotationError = null;
  let logger = null;
  try {
    process.chdir(work);
    await fsp.mkdir('./logs');
    await fsp.writeFile(path.join('logs', oldFileName), 'old log\n');
    logger = await Logger.create({
      path: './logs',
      home: work,
      keepDays: 5,
      toStdout: [],
      toFile: [],
    });
    logger.on('error', (error) => {
      rotationError = error;
    });
    process.chdir(away);
    await logger.rotate();
  } finally {
    process.chdir(originalCwd);
    if (logger) await logger.close();
    await fsp.rm(root, { recursive: true, force: true });
  }

  if (rotationError) {
    throw new Error(
      `Rotation failed with ${rotationError.code}: ${rotationError.message}`,
    );
  }
});
