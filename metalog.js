'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const util = require('node:util');
const EventEmitter = require('node:events');
const readline = require('node:readline');

const metautil = require('metautil');
const concolor = require('concolor');

const DAY_MILLISECONDS = metautil.duration('1d');
const DEFAULT_FLUSH_INTERVAL = metautil.duration('3s');
const DEFAULT_BUFFER_THRESHOLD = 64 * 1024;
const DEFAULT_KEEP_DAYS = 1;
const STACK_AT = '  at ';
const TAG_LENGTH = 6;
const LINE_SEPARATOR = ';';
const INDENT = 2;
const DATE_LEN = 'YYYY-MM-DD'.length;
const TIME_START = DATE_LEN + 1;
const TIME_END = TIME_START + 'HH:MM:SS'.length;

const LOG_TAGS = ['log', 'info', 'warn', 'debug', 'error'];

const ROLLOVER_RETRY = metautil.duration('1m');

const CRASH_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGUSR2'];

const METALOG_FILE = /^\d{4}-\d{2}-\d{2}-W.+\.log$/;

const TAG_COLOR = {
  log: 'b,black/white',
  info: 'b,white/blue',
  warn: 'b,black/yellow',
  debug: 'b,white/green',
  error: 'b,yellow/red',
};

const TEXT_COLOR = {
  log: 'white',
  info: 'white',
  warn: 'b,yellow',
  debug: 'b,green',
  error: 'red',
};

const createPainters = (styles) => {
  const painters = {};
  for (const tag of LOG_TAGS) {
    const sample = concolor(styles[tag])('|');
    const [open, close] = sample.split('|');
    painters[tag] = (text) => open + text + close;
  }
  return painters;
};

const paintTag = createPainters(TAG_COLOR);
const paintText = createPainters(TEXT_COLOR);

const DEFAULT_FLAGS = {
  log: false,
  info: false,
  warn: false,
  debug: false,
  error: false,
};

const logTags = (tags) => {
  const flags = { ...DEFAULT_FLAGS };
  for (const tag of tags) flags[tag] = true;
  return flags;
};

const nowDays = () => {
  const now = new Date();
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth();
  const d = now.getUTCDate();
  return Math.floor(Date.UTC(y, m, d) / DAY_MILLISECONDS);
};

let lastTime = 0;
let lastTimestamp = '';

const getTimestamp = () => {
  const now = Date.now();
  if (now !== lastTime) {
    lastTime = now;
    lastTimestamp = new Date(now).toISOString();
  }
  return lastTimestamp;
};

const formatArgs = (args) => {
  if (args.length === 1 && typeof args[0] === 'string') return args[0];
  return util.format(...args);
};

const renderPretty = (worker, tag, message, timestamp) => {
  const paint = paintText[tag];
  const time = paint(timestamp.substring(TIME_START, TIME_END));
  const id = paint(worker);
  const mark = paintTag[tag](` ${tag.padEnd(TAG_LENGTH)}`);
  return `${time}  ${id}  ${mark}  ${paint(message)}`;
};

const renderFile = (tag, message, timestamp) => {
  const line = message.replaceAll('\n', LINE_SEPARATOR);
  return `${timestamp} [${tag}] ${line}`;
};

const nameToDays = (fileName = '') => {
  if (fileName.length < DATE_LEN) {
    throw new Error(`Invalid filename: ${fileName}`);
  }
  const date = fileName.substring(0, DATE_LEN);
  const [year, month, day] = date.split('-').map(Number);
  const utc = Date.UTC(year, month - 1, day);
  if (isNaN(utc)) {
    throw new Error(`Invalid filename: ${fileName}`);
  }
  return Math.floor(utc / DAY_MILLISECONDS);
};

const getNextReopen = () => {
  const now = new Date();
  const curTime = now.getTime();
  const nextDate = now.setUTCHours(0, 0, 0, 0);
  return nextDate - curTime + DAY_MILLISECONDS;
};

class BufferedStream extends EventEmitter {
  #writable = null;
  #buffers = [];
  #text = '';
  #size = 0;
  #threshold = DEFAULT_BUFFER_THRESHOLD;
  #flushTimer = null;
  #waiting = [];
  #writing = null;
  #lossReported = false;
  #closing = null;

  constructor(options = {}) {
    super();
    const { stream, writeBuffer, flushInterval } = options;
    if (!stream) throw new Error('Stream is required');
    this.#writable = stream;
    if (writeBuffer) this.#threshold = writeBuffer;
    let flushEvery = DEFAULT_FLUSH_INTERVAL;
    if (flushInterval > 0) flushEvery = flushInterval;
    this.#flushTimer = setInterval(() => {
      if (this.#size > 0 && !this.#writing) this.#writeBatch();
    }, flushEvery);
  }

  write(chunk) {
    if (typeof chunk === 'string') {
      this.#text += chunk;
    } else {
      this.#encodeText();
      this.#buffers.push(chunk);
    }
    this.#size += chunk.length;
    if (this.#size >= this.#threshold && !this.#writing) this.#writeBatch();
  }

  flush(callback) {
    let done = null;
    const promise = new Promise((resolve, reject) => {
      done = (error) => {
        if (error) reject(error);
        else resolve();
        if (callback) callback(error);
      };
    });
    promise.catch(() => {});
    if (this.#size > 0) {
      this.#waiting.push(done);
      if (!this.#writing) this.#writeBatch();
    } else if (this.#writing) {
      this.#writing.push(done);
    } else {
      done();
    }
    return promise;
  }

  unref() {
    this.#flushTimer.unref();
  }

  flushSync() {
    if (this.#size === 0) return;
    const { fd } = this.#writable;
    if (typeof fd !== 'number') {
      if (!this.#writing) this.#writeBatch();
      return;
    }
    const waiting = this.#waiting;
    this.#waiting = [];
    fs.appendFileSync(fd, this.#takeBatch());
    for (const done of waiting) done();
  }

  close() {
    if (!this.#closing) this.#closing = this.#close();
    return this.#closing;
  }

  async #close() {
    clearInterval(this.#flushTimer);
    const writable = this.#writable;
    if (writable.destroyed || writable.closed) {
      if (this.#size > 0 && !this.#writing) this.#writeBatch();
      return;
    }
    await this.flush();
    await new Promise((resolve, reject) => {
      writable.end((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }

  #encodeText() {
    if (this.#text === '') return;
    this.#buffers.push(Buffer.from(this.#text));
    this.#text = '';
  }

  #takeBatch() {
    this.#encodeText();
    const buffers = this.#buffers;
    this.#buffers = [];
    this.#size = 0;
    return buffers.length === 1 ? buffers[0] : Buffer.concat(buffers);
  }

  #writeBatch() {
    const writable = this.#writable;
    const batch = this.#takeBatch();
    const waiting = this.#waiting;
    this.#waiting = [];
    if (writable.destroyed || writable.closed) {
      const error = new Error('Buffered data is lost: stream is closed');
      for (const done of waiting) done(error);
      this.#reportLoss(error);
      return;
    }
    this.#writing = waiting;
    writable.write(batch, (error) => {
      this.#writing = null;
      if (this.#size > 0) this.#writeBatch();
      else this.emit('drain');
      for (const done of waiting) done(error);
    });
  }

  #reportLoss(error) {
    if (this.#lossReported) return;
    this.#lossReported = true;
    if (this.listenerCount('error') > 0) this.emit('error', error);
  }
}

const crashBuffers = new Set();

const saveBuffers = () => {
  for (const buffer of crashBuffers) {
    try {
      buffer.flushSync();
    } catch (error) {
      console.error(error);
    }
  }
};

const onCrashSignal = async (signal) => {
  const hasOtherListeners = process.listenerCount(signal) > 1;
  if (hasOtherListeners) return void saveBuffers();
  process.off(signal, onCrashSignal);
  const flushing = [...crashBuffers].map((buffer) => buffer.flush());
  await Promise.allSettled(flushing);
  saveBuffers();
  process.kill(process.pid, signal);
};

const addCrashBuffer = (buffer) => {
  if (crashBuffers.size === 0) {
    process.on('exit', saveBuffers);
    for (const signal of CRASH_SIGNALS) {
      process.prependListener(signal, onCrashSignal);
    }
  }
  crashBuffers.add(buffer);
};

const removeCrashBuffer = (buffer) => {
  if (!crashBuffers.delete(buffer) || crashBuffers.size > 0) return;
  process.off('exit', saveBuffers);
  for (const signal of CRASH_SIGNALS) process.off(signal, onCrashSignal);
};

class Formatter {
  #worker = 'W0';
  #home = '';

  constructor(options = {}) {
    const { worker, home } = options;
    if (worker) this.#worker = worker;
    if (home) this.#home = home;
  }

  format(tag, indent, args) {
    let line = formatArgs(args);
    if (tag === 'error' || tag === 'debug') line = this.normalizeStack(line);
    return ' '.repeat(indent) + line;
  }

  formatPretty(tag, indent, args) {
    const message = this.format(tag, indent, args);
    return renderPretty(this.#worker, tag, message, getTimestamp());
  }

  formatFile(tag, indent, args) {
    const message = this.format(tag, indent, args);
    return renderFile(tag, message, getTimestamp());
  }

  formatJson(tag, indent, args) {
    const timestamp = getTimestamp();
    const worker = this.#worker;
    const json = { timestamp, worker, tag, message: null };
    const head = args[0];
    let rest = args;
    if (metautil.isError(head)) {
      json.error = this.expandError(head);
      rest = args.slice(1);
    } else if (head !== null && typeof head === 'object') {
      Object.assign(json, head, { timestamp, worker, tag });
      rest = args.slice(1);
    }
    json.message = formatArgs(rest);
    try {
      return JSON.stringify(json);
    } catch {
      const message = util.format(...args);
      return JSON.stringify({ timestamp, worker, tag, message });
    }
  }

  normalizeStack(stack) {
    if (!stack) return 'No stack trace to log';
    let res = stack.replaceAll(STACK_AT, '');
    if (this.#home) res = res.replaceAll(this.#home, '');
    return res;
  }

  expandError(error) {
    return {
      message: error.message,
      stack: this.normalizeStack(error.stack),
      ...error,
    };
  }
}

class Console {
  #logger;
  #groupIndent = 0;
  #counts = new Map();
  #times = new Map();
  #readline = readline;

  constructor(logger) {
    this.#logger = logger;
  }

  assert(assertion, ...args) {
    if (!assertion) {
      const noArgs = args.length === 0;
      const message = noArgs ? 'Assertion failed' : util.format(...args);
      this.#logger.write('error', this.#groupIndent, [message]);
    }
  }

  clear() {
    this.#readline.cursorTo(process.stdout, 0, 0);
    this.#readline.clearScreenDown(process.stdout);
  }

  count(label = 'default') {
    const current = this.#counts.get(label) ?? 0;
    const countValue = current + 1;
    this.#counts.set(label, countValue);
    this.#logger.write('debug', this.#groupIndent, [`${label}: ${countValue}`]);
  }

  countReset(label = 'default') {
    this.#counts.delete(label);
  }

  debug(...args) {
    this.#logger.write('debug', this.#groupIndent, args);
  }

  dir(obj, options) {
    const inspected = util.inspect(obj, options);
    this.#logger.write('debug', this.#groupIndent, [inspected]);
  }

  dirxml(...data) {
    this.#logger.write('debug', this.#groupIndent, data);
  }

  trace(...args) {
    const msg = util.format(...args);
    const error = new Error(msg);
    this.#logger.write('debug', this.#groupIndent, [`Trace${error.stack}`]);
  }

  info(...args) {
    this.#logger.write('info', this.#groupIndent, args);
  }

  log(...args) {
    this.#logger.write('log', this.#groupIndent, args);
  }

  warn(...args) {
    this.#logger.write('warn', this.#groupIndent, args);
  }

  error(...args) {
    this.#logger.write('error', this.#groupIndent, args);
  }

  group(...args) {
    if (args.length !== 0) this.log(...args);
    this.#groupIndent += INDENT;
  }

  groupCollapsed(...args) {
    this.group(...args);
  }

  groupEnd() {
    if (this.#groupIndent === 0) return;
    this.#groupIndent -= INDENT;
  }

  table(tabularData, properties) {
    const opts = { showHidden: false, depth: null, colors: false };
    let data = tabularData;
    if (properties) {
      if (!Array.isArray(data)) data = [data];
      data = data.map((item) => {
        const record = {};
        for (const prop of properties) {
          if (Object.hasOwn(item, prop)) record[prop] = item[prop];
        }
        return record;
      });
    }
    this.#logger.write('log', 0, [util.inspect(data, opts)]);
  }

  time(label = 'default') {
    this.#times.set(label, process.hrtime.bigint());
  }

  timeEnd(label = 'default') {
    const startTime = this.#times.get(label);
    if (startTime === undefined) {
      const msg = `Warning: No such label '${label}'`;
      this.#logger.write('warn', this.#groupIndent, [msg]);
      return;
    }
    this.#times.delete(label);
    const elapsed = Number(process.hrtime.bigint() - startTime) / 1e6;
    const output = `${label}: ${elapsed}ms`;
    this.#logger.write('debug', this.#groupIndent, [output]);
  }

  timeLog(label = 'default', ...data) {
    const startTime = this.#times.get(label);
    if (startTime === undefined) {
      const msg = `Warning: No such label '${label}'`;
      this.#logger.write('warn', this.#groupIndent, [msg]);
      return;
    }
    const elapsed = Number(process.hrtime.bigint() - startTime) / 1e6;
    const message = data.length > 0 ? util.format(...data) : '';
    const suffix = message ? ` ${message}` : '';
    const output = `${label}: ${elapsed}ms${suffix}`;
    this.#logger.write('debug', this.#groupIndent, [output]);
  }
}

class Logger extends EventEmitter {
  active = false;
  #worker = 'W0';
  #createStream = fs.createWriteStream;
  #options = null;
  #keepDays = DEFAULT_KEEP_DAYS;
  #rolloverTimer = null;
  #file = '';
  #fsEnabled = false;
  #toFile = null;
  #toStdout = null;
  #buffer = null;
  #formatter = null;
  #opened = false;
  #lifecycle = Promise.resolve();

  constructor(options) {
    super();
    this.#options = options;
    const { workerId, createStream, keepDays, home, json } = options;
    const { toFile = LOG_TAGS, toStdout = LOG_TAGS } = options;
    this.path = path.resolve(options.path);
    this.home = home ? path.resolve(home) : undefined;
    this.console = new Console(this);
    if (workerId) this.#worker = `W${workerId}`;
    this.#toFile = logTags(toFile);
    this.#toStdout = logTags(toStdout);
    if (createStream) this.#createStream = createStream;
    if (typeof keepDays === 'number' && keepDays >= 0) {
      this.#keepDays = keepDays;
    }
    this.#fsEnabled = toFile.length !== 0;
    const formatterOptions = { json, worker: this.#worker, home: this.home };
    this.#formatter = new Formatter(formatterOptions);
    return this.open();
  }

  static async create(options) {
    return new Logger(options);
  }

  open() {
    return this.#enqueue(() => this.#open());
  }

  close() {
    this.active = false;
    return this.#enqueue(() => this.#close());
  }

  async rotate() {
    if (this.#keepDays === 0) return;
    const today = nowDays();
    try {
      const files = await fsp.readdir(this.path);
      const expired = files.filter((fileName) => {
        if (!METALOG_FILE.test(fileName)) return false;
        return today - nameToDays(fileName) >= this.#keepDays;
      });
      await Promise.all(expired.map((fileName) => this.#remove(fileName)));
    } catch (error) {
      this.#report(error);
    }
  }

  write(tag, indent, args) {
    const toStdout = this.#toStdout[tag];
    const toFile = this.#toFile[tag] && this.active;
    if (!toStdout && !toFile) return;
    const formatter = this.#formatter;
    if (this.#options.json) {
      const line = `${formatter.formatJson(tag, indent, args)}\n`;
      if (toStdout) process.stdout.write(line);
      if (toFile) this.#buffer.write(line);
      return;
    }
    const timestamp = getTimestamp();
    const message = formatter.format(tag, indent, args);
    if (toStdout) {
      const line = renderPretty(this.#worker, tag, message, timestamp);
      process.stdout.write(`${line}\n`);
    }
    if (toFile) {
      this.#buffer.write(`${renderFile(tag, message, timestamp)}\n`);
    }
  }

  flush(callback) {
    if (this.#buffer) return this.#buffer.flush(callback);
    if (callback) callback();
    return Promise.resolve();
  }

  #enqueue(operation) {
    const result = this.#lifecycle.then(operation);
    this.#lifecycle = result.catch(() => {});
    return result;
  }

  async #open() {
    if (this.#opened) return this;
    if (this.#fsEnabled) {
      try {
        await this.#openFile();
      } catch (error) {
        if (this.listenerCount('error') > 0) this.emit('error', error);
        throw error;
      }
    }
    this.#opened = true;
    this.active = true;
    if (this.#fsEnabled) await this.rotate();
    return this;
  }

  async #close() {
    if (!this.#opened) return;
    this.#opened = false;
    this.active = false;
    clearTimeout(this.#rolloverTimer);
    const buffer = this.#buffer;
    const file = this.#file;
    try {
      if (buffer) await this.#closeFile(buffer, file);
    } finally {
      this.#buffer = null;
      this.emit('close');
    }
  }

  async #rollover() {
    if (!this.active) return;
    const buffer = this.#buffer;
    const file = this.#file;
    try {
      await this.#openFile();
    } catch (error) {
      this.#scheduleRollover(ROLLOVER_RETRY);
      this.#report(error);
      return;
    }
    try {
      await this.#closeFile(buffer, file);
    } catch (error) {
      this.#report(error);
    }
    this.emit('close');
    await this.rotate();
  }

  #scheduleRollover(delay) {
    this.#rolloverTimer = setTimeout(() => {
      this.#enqueue(() => this.#rollover());
    }, delay);
    if (this.#options.crash === 'flush') this.#rolloverTimer.unref();
  }

  async #openFile() {
    try {
      await fsp.mkdir(this.path, { recursive: true });
    } catch (cause) {
      const message = `Can not create directory: ${this.path}`;
      throw new Error(message, { cause });
    }
    const file = path.join(
      this.path,
      `${metautil.nowDate()}-${this.#worker}.log`,
    );
    const stream = this.#createStream(file, { flags: 'a' });
    try {
      await EventEmitter.once(stream, 'open');
    } catch (cause) {
      const message = `Can't open log file: ${file}, ${cause.message}`;
      throw new Error(message, { cause });
    }
    stream.on('error', (cause) => {
      const message = `Can't write log file: ${file}, ${cause.message}`;
      this.emit('error', new Error(message, { cause }));
    });
    const { writeBuffer, flushInterval, crash } = this.#options;
    const buffer = new BufferedStream({ stream, writeBuffer, flushInterval });
    buffer.on('error', (error) => this.#report(error));
    this.#file = file;
    this.#buffer = buffer;
    this.#scheduleRollover(getNextReopen());
    if (crash === 'flush') {
      addCrashBuffer(buffer);
      buffer.unref();
    }
  }

  async #closeFile(buffer, file) {
    try {
      await buffer.close();
    } finally {
      removeCrashBuffer(buffer);
    }
    const isReopened = this.#buffer !== buffer && this.#file === file;
    if (isReopened) return;
    try {
      const { size } = await fsp.stat(file);
      if (size === 0) await fsp.unlink(file);
    } catch (error) {
      if (error.code !== 'ENOENT') this.#report(error);
    }
  }

  async #remove(fileName) {
    try {
      await fsp.unlink(path.join(this.path, fileName));
    } catch (error) {
      if (error.code !== 'ENOENT') this.#report(error);
    }
  }

  #report(error) {
    if (this.listenerCount('error') > 0) this.emit('error', error);
    else process.emitWarning(error);
  }
}

module.exports = {
  Logger,
  Console,
  BufferedStream,
  Formatter,
  nowDays,
  nameToDays,
};
