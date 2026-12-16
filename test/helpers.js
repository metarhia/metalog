'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const { Writable } = require('node:stream');
const { spawnSync } = require('node:child_process');

const HOUR_MS = 60 * 60 * 1000;

class ControllableWritable extends Writable {
  constructor(options = {}) {
    super();
    this.chunks = [];
    this.pending = [];
    this.hold = false;
    this.failure = null;
    this.ended = false;
    this.on('finish', () => {
      this.ended = true;
    });
    if (options.open !== false) {
      process.nextTick(() => {
        this.emit('open');
      });
    }
  }

  _write(chunk, encoding, callback) {
    this.chunks.push(Buffer.from(chunk));
    if (this.hold) {
      this.pending.push(callback);
      return;
    }
    if (this.failure) {
      const error = this.failure;
      this.failure = null;
      callback(error);
      return;
    }
    callback();
  }

  release(error = this.failure) {
    this.failure = null;
    const pending = this.pending.splice(0);
    for (const callback of pending) callback(error || undefined);
  }

  text() {
    if (this.chunks.length === 0) return '';
    return Buffer.concat(this.chunks).toString();
  }

  byteLength() {
    let size = 0;
    for (const chunk of this.chunks) size += chunk.length;
    return size;
  }
}

const createTempDir = async () =>
  fsp.mkdtemp(path.join(os.tmpdir(), 'metalog-'));

const removeTempDir = async (dir) => {
  await fsp.rm(dir, { recursive: true, force: true });
};

const fileOptions = (dir, extra = {}) => ({
  path: dir,
  toStdout: [],
  toFile: ['info'],
  flushInterval: HOUR_MS,
  writeBuffer: 1024 * 1024,
  keepDays: 1,
  ...extra,
});

const captureStdout = async (fn) => {
  const chunks = [];
  const original = process.stdout.write;
  process.stdout.write = (chunk, encoding, callback) => {
    const text = Buffer.isBuffer(chunk) ? chunk.toString() : String(chunk);
    chunks.push(text);
    if (typeof encoding === 'function') encoding();
    else if (typeof callback === 'function') callback();
    return true;
  };
  try {
    return await fn(chunks);
  } finally {
    process.stdout.write = original;
  }
};

const captureTimers = async (fn) => {
  const timers = new Set();
  const originalTimeout = global.setTimeout;
  const originalInterval = global.setInterval;
  const originalClearTimeout = global.clearTimeout;
  const originalClearInterval = global.clearInterval;

  global.setTimeout = (callback, delay, ...args) => {
    const timer = originalTimeout(callback, delay, ...args);
    timers.add(timer);
    return timer;
  };
  global.setInterval = (callback, delay, ...args) => {
    const timer = originalInterval(callback, delay, ...args);
    timers.add(timer);
    return timer;
  };
  global.clearTimeout = (timer) => {
    timers.delete(timer);
    return originalClearTimeout(timer);
  };
  global.clearInterval = (timer) => {
    timers.delete(timer);
    return originalClearInterval(timer);
  };

  try {
    return await fn(() => timers.size);
  } finally {
    global.setTimeout = originalTimeout;
    global.setInterval = originalInterval;
    global.clearTimeout = originalClearTimeout;
    global.clearInterval = originalClearInterval;
    for (const timer of timers) {
      originalClearTimeout(timer);
      originalClearInterval(timer);
    }
  }
};

const withFakeMidnight = async (fn) => {
  const original = { Date, setTimeout, clearTimeout };
  let now = Date.parse('2026-11-07T23:59:59.500Z');
  const timers = new Map();

  global.Date = class extends original.Date {
    constructor(...args) {
      const values = args.length === 0 ? [now] : args;
      super(...values);
    }

    static now() {
      return now;
    }
  };
  global.setTimeout = (callback) => {
    const timer = {};
    timers.set(timer, callback);
    return timer;
  };
  global.clearTimeout = (timer) => {
    timers.delete(timer);
  };

  const passMidnight = () => {
    now += 1000;
    const callbacks = [...timers.values()];
    timers.clear();
    for (const callback of callbacks) callback();
  };
  const pending = () => timers.size;

  try {
    await fn({ passMidnight, pending });
  } finally {
    Object.assign(global, original);
  }
};

const runScript = (body) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'metalog-'));
  const metalog = require.resolve('..');
  const script = `
    'use strict';
    const fs = require('node:fs');
    const path = require('node:path');
    const { Logger } = require(${JSON.stringify(metalog)});
    const dir = ${JSON.stringify(dir)};
    ${body}
  `;
  const options = { encoding: 'utf8', timeout: 10000 };
  const result = spawnSync(process.execPath, ['-e', script], options);
  let log = '';
  for (const name of fs.readdirSync(dir)) {
    log += fs.readFileSync(path.join(dir, name), 'utf8');
  }
  fs.rmSync(dir, { recursive: true, force: true });
  return { ...result, log };
};

module.exports = {
  HOUR_MS,
  ControllableWritable,
  createTempDir,
  removeTempDir,
  fileOptions,
  captureStdout,
  captureTimers,
  withFakeMidnight,
  runScript,
};
