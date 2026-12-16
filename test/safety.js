'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const util = require('node:util');
const EventEmitter = require('node:events');

const { Logger, BufferedStream } = require('..');
const {
  HOUR_MS,
  ControllableWritable,
  createTempDir,
  removeTempDir,
  fileOptions,
  captureStdout,
  captureTimers,
  withFakeMidnight,
  runScript,
} = require('./helpers.js');

const { once } = EventEmitter;

const nextTick = () =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

test.describe('logger safety', { concurrency: 1 }, () => {
  test('create resolves after the file stream is ready', async () => {
    const dir = await createTempDir();
    const logger = await Logger.create(fileOptions(dir));
    logger.on('error', () => {});
    try {
      logger.write('info', 0, ['ready-marker']);
      await new Promise((resolve) => {
        logger.flush(resolve);
      });
      const names = await fsp.readdir(dir);
      assert.equal(names.length, 1);
      const body = await fsp.readFile(path.join(dir, names[0]), 'utf8');
      assert.match(body, /ready-marker/);
    } finally {
      await logger.close();
      await removeTempDir(dir);
    }
  });

  test('empty toFile creates no directory', async () => {
    const root = await createTempDir();
    const dir = path.join(root, 'nested');
    const logger = await Logger.create(
      fileOptions(dir, { toStdout: ['info'], toFile: [] }),
    );
    try {
      await captureStdout(async (chunks) => {
        logger.write('info', 0, ['stdout-only']);
        assert.equal(fs.existsSync(dir), false);
        assert.equal(
          chunks.some((chunk) => chunk.includes('stdout-only')),
          true,
        );
      });
    } finally {
      await logger.close();
      await removeTempDir(root);
    }
  });

  test('awaited flush resolves after the writable callback', async () => {
    const dir = await createTempDir();
    let stream;
    const logger = await Logger.create(
      fileOptions(dir, {
        createStream() {
          stream = new ControllableWritable();
          stream.hold = true;
          return stream;
        },
      }),
    );
    logger.on('error', () => {});
    try {
      logger.write('info', 0, ['flush-marker']);
      let settled = false;
      const returned = logger.flush();
      assert.equal(returned instanceof Promise, true);
      const pending = returned.then(() => {
        settled = true;
      });
      await nextTick();
      assert.equal(settled, false);
      stream.release();
      await pending;
      assert.match(stream.text(), /flush-marker/);
    } finally {
      stream.release();
      await logger.close();
      await removeTempDir(dir);
    }
  });

  test('flush callback and promise report the same write error', async () => {
    const dir = await createTempDir();
    let stream;
    const logger = await Logger.create(
      fileOptions(dir, {
        createStream() {
          stream = new ControllableWritable();
          stream.hold = true;
          return stream;
        },
      }),
    );
    logger.on('error', () => {});
    try {
      logger.write('info', 0, ['will-fail']);
      let callbackError = null;
      const returned = logger.flush((error) => {
        callbackError = error || null;
      });
      assert.equal(returned instanceof Promise, true);
      let promiseError = null;
      const pending = returned.then(
        () => {},
        (error) => {
          promiseError = error;
        },
      );
      stream.release(new Error('disk full'));
      await pending;
      assert.ok(callbackError instanceof Error);
      assert.equal(promiseError, callbackError);
    } finally {
      stream.release();
      await logger.close();
      await removeTempDir(dir);
    }
  });

  test('a flush callback receives the writable error', async () => {
    const dir = await createTempDir();
    try {
      await captureTimers(async () => {
        let stream;
        const logger = await Logger.create(
          fileOptions(dir, {
            createStream() {
              stream = new ControllableWritable();
              stream.hold = true;
              return stream;
            },
          }),
        );
        logger.on('error', () => {});
        try {
          logger.write('info', 0, ['will-fail']);
          const pending = new Promise((resolve) => {
            logger.flush((error) => {
              resolve(error || null);
            });
          });
          stream.release(new Error('disk full'));
          const error = await pending;
          assert.equal(error && error.message, 'disk full');
        } finally {
          stream.release();
          await Promise.race([logger.close().catch(() => {}), nextTick()]);
        }
      });
    } finally {
      await removeTempDir(dir);
    }
  });

  test('a flush waiting on an in-flight write receives its error', async () => {
    const dir = await createTempDir();
    try {
      await captureTimers(async () => {
        let stream;
        const logger = await Logger.create(
          fileOptions(dir, {
            createStream() {
              stream = new ControllableWritable();
              stream.hold = true;
              return stream;
            },
          }),
        );
        logger.on('error', () => {});
        try {
          logger.write('info', 0, ['queued']);
          logger.flush();
          const pending = new Promise((resolve) => {
            logger.flush((error) => {
              resolve(error || null);
            });
          });
          stream.release(new Error('disk full'));
          const error = await pending;
          assert.equal(error && error.message, 'disk full');
        } finally {
          stream.release();
          await Promise.race([logger.close().catch(() => {}), nextTick()]);
        }
      });
    } finally {
      await removeTempDir(dir);
    }
  });

  test('flush on a destroyed writable reports failure', async () => {
    const stream = new ControllableWritable();
    const buffered = new BufferedStream({
      stream,
      writeBuffer: 1024 * 1024,
      flushInterval: HOUR_MS,
    });
    buffered.write(Buffer.from('pending\n'));
    stream.destroy();
    try {
      const error = await new Promise((resolve) => {
        buffered.flush((failure) => {
          resolve(failure || null);
        });
      });
      assert.ok(error instanceof Error);
      const result = await Promise.race([
        buffered.close().then(
          () => 'closed',
          () => 'rejected',
        ),
        new Promise((resolve) => {
          setTimeout(() => resolve('timeout'), 50);
        }),
      ]);
      assert.notEqual(result, 'timeout');
    } finally {
      await Promise.race([
        buffered.close().then(
          () => {},
          () => {},
        ),
        new Promise((resolve) => {
          setTimeout(() => resolve(), 50);
        }),
      ]);
    }
  });

  test('close waits for bytes already accepted by flush', async () => {
    const dir = await createTempDir();
    let stream;
    const logger = await Logger.create(
      fileOptions(dir, {
        createStream() {
          stream = new ControllableWritable();
          return stream;
        },
      }),
    );
    logger.on('error', () => {});
    try {
      stream.hold = true;
      logger.write('info', 0, ['accepted']);
      let closed = false;
      const pending = logger.close().then(() => {
        closed = true;
      });
      await nextTick();
      assert.equal(closed, false);
      assert.match(stream.text(), /accepted/);
      stream.release();
      await pending;
    } finally {
      stream.release();
      await logger.close();
      await removeTempDir(dir);
    }
  });

  test('concurrent close emits close once and can be repeated', async () => {
    const dir = await createTempDir();
    const logger = await Logger.create(fileOptions(dir));
    logger.on('error', () => {});
    let closes = 0;
    logger.on('close', () => {
      closes += 1;
    });
    try {
      await Promise.all([logger.close(), logger.close()]);
      assert.equal(closes, 1);
      await logger.close();
      assert.equal(closes, 1);
    } finally {
      await removeTempDir(dir);
    }
  });

  test('concurrent open shares one in-flight open', async () => {
    const dir = await createTempDir();
    const streams = [];
    const events = new EventEmitter();
    const createStream = () => {
      const stream = new ControllableWritable({ open: streams.length === 0 });
      streams.push(stream);
      events.emit('stream', stream);
      return stream;
    };
    const logger = await Logger.create(fileOptions(dir, { createStream }));
    try {
      await logger.close();
      const created = once(events, 'stream');
      let isSettled = false;
      const opening = Promise.all([logger.open(), logger.open()]);
      opening.then(() => {
        isSettled = true;
      });
      await created;
      await nextTick();
      assert.equal(isSettled, false);
      streams[1].emit('open');
      await opening;
      assert.equal(streams.length, 2);
      assert.equal(logger.active, true);
    } finally {
      await logger.close();
      await removeTempDir(dir);
    }
  });

  test('directory creation failure leaves no timer', async () => {
    const root = await createTempDir();
    const blocker = path.join(root, 'not-a-directory');
    await fsp.writeFile(blocker, 'x');
    try {
      await captureTimers(async (pending) => {
        await assert.rejects(
          Logger.create(fileOptions(blocker)),
          /Can not create directory/,
        );
        assert.equal(pending(), 0);
      });
    } finally {
      await removeTempDir(root);
    }
  });

  test('a stream that fails to open rejects create', () => {
    const result = runScript(`
      const { Writable } = require('node:stream');
      const createStream = () => {
        const stream = new Writable();
        process.nextTick(() => {
          stream.destroy(new Error('boom'));
        });
        return stream;
      };
      Logger.create({ path: dir, toStdout: [], createStream }).then(
        () => console.log('resolved'),
        (error) => console.log('rejected', error.message),
      );
    `);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /rejected.*boom/);
    assert.doesNotMatch(result.stderr, /Unhandled/);
  });

  test('keepDays 0 does not delete old files', async () => {
    const dir = await createTempDir();
    const oldName = '2020-01-01-W0.log';
    await fsp.writeFile(path.join(dir, oldName), 'old\n');
    const logger = await Logger.create(fileOptions(dir, { keepDays: 0 }));
    logger.on('error', () => {});
    try {
      const names = await fsp.readdir(dir);
      assert.equal(names.includes(oldName), true);
    } finally {
      await logger.close();
      await removeTempDir(dir);
    }
  });

  test('rotate deletes only expired metalog files', async () => {
    const dir = await createTempDir();
    const expired = '2019-06-01-W0.log';
    const today = new Date().toISOString().slice(0, 10);
    const fresh = `${today}-W3.log`;
    await fsp.writeFile(path.join(dir, expired), 'old\n');
    await fsp.writeFile(path.join(dir, fresh), 'new\n');
    const logger = await Logger.create(fileOptions(dir, { keepDays: 1 }));
    logger.on('error', () => {});
    try {
      const names = await fsp.readdir(dir);
      assert.equal(names.includes(expired), false);
      assert.equal(names.includes(fresh), true);
    } finally {
      await logger.close();
      await removeTempDir(dir);
    }
  });

  test('rotation skips unrelated names and cleans expired files', async () => {
    const dir = await createTempDir();
    const notes = 'notes.log';
    const expired = '2019-01-01-W0.log';
    await fsp.writeFile(path.join(dir, notes), 'keep\n');
    await fsp.writeFile(path.join(dir, expired), 'old\n');
    const errors = [];
    try {
      await captureTimers(async () => {
        const original = process.stdout.write;
        process.stdout.write = () => true;
        try {
          const logger = await Logger.create(fileOptions(dir));
          logger.on('error', (error) => {
            errors.push(error);
          });
          await logger.close();
        } finally {
          process.stdout.write = original;
        }
      });
      const names = await fsp.readdir(dir);
      assert.equal(names.includes(notes), true);
      assert.equal(names.includes(expired), false);
      assert.equal(errors.length, 0);
    } finally {
      await removeTempDir(dir);
    }
  });

  test('unlink failures during rotation are reported', async () => {
    const dir = await createTempDir();
    const blocked = '2020-01-01-W1.log';
    await fsp.mkdir(path.join(dir, blocked));
    const logger = await Logger.create(fileOptions(dir));
    const errors = [];
    logger.on('error', (error) => {
      errors.push(error);
    });
    try {
      await logger.rotate();
      assert.ok(errors.length > 0);
      const names = await fsp.readdir(dir);
      assert.equal(names.includes(blocked), true);
    } finally {
      await logger.close();
      await removeTempDir(dir);
    }
  });

  test('midnight rollover keeps every line', async () => {
    const dir = await createTempDir();
    await withFakeMidnight(async ({ passMidnight }) => {
      const logger = await Logger.create(fileOptions(dir, { keepDays: 5 }));
      try {
        logger.write('info', 0, ['before-roll']);
        const closed = once(logger, 'close');
        passMidnight();
        logger.write('info', 0, ['during-roll']);
        await closed;
        logger.write('info', 0, ['after-roll']);
        await logger.close();
        const before = await fsp.readFile(
          path.join(dir, '2026-11-07-W0.log'),
          'utf8',
        );
        const after = await fsp.readFile(
          path.join(dir, '2026-11-08-W0.log'),
          'utf8',
        );
        assert.match(before, /before-roll/);
        assert.match(before + after, /during-roll/);
        assert.doesNotMatch(before, /after-roll/);
        assert.match(after, /after-roll/);
      } finally {
        await logger.close();
        await removeTempDir(dir);
      }
    });
  });

  test('close during midnight rollover leaves logger closed', async () => {
    const dir = await createTempDir();
    await withFakeMidnight(async ({ passMidnight, pending }) => {
      const logger = await Logger.create(fileOptions(dir, { keepDays: 5 }));
      try {
        logger.write('info', 0, ['line']);
        passMidnight();
        await nextTick();
        await logger.close();
        for (let i = 0; i < 20; i++) await nextTick();
        assert.equal(logger.active, false);
        assert.equal(pending(), 0);
      } finally {
        await removeTempDir(dir);
      }
    });
  });

  test('failed rollover keeps the current file and retries', async () => {
    const dir = await createTempDir();
    let isBroken = false;
    const createStream = (file, options) => {
      const target = isBroken ? path.join(dir, 'missing', 'file') : file;
      return fs.createWriteStream(target, options);
    };
    await withFakeMidnight(async ({ passMidnight, pending }) => {
      const options = fileOptions(dir, { keepDays: 5, createStream });
      const logger = await Logger.create(options);
      try {
        isBroken = true;
        const failed = new Promise((resolve) => {
          logger.once('error', resolve);
        });
        passMidnight();
        const error = await failed;
        assert.match(error.message, /Can't open log file/);
        assert.equal(logger.active, true);
        assert.equal(pending(), 1);
        logger.write('info', 0, ['still-logged']);
        await logger.close();
        const body = await fsp.readFile(
          path.join(dir, '2026-11-07-W0.log'),
          'utf8',
        );
        assert.match(body, /still-logged/);
      } finally {
        await logger.close();
        await removeTempDir(dir);
      }
    });
  });

  test('synchronous burst loses no lines', async () => {
    const dir = await createTempDir();
    const count = 20000;
    const logger = await Logger.create(fileOptions(dir, { writeBuffer: 1024 }));
    try {
      for (let i = 0; i < count; i++) logger.write('info', 0, [`line ${i}`]);
      await logger.close();
      const names = await fsp.readdir(dir);
      const body = await fsp.readFile(path.join(dir, names[0]), 'utf8');
      const lines = body.trimEnd().split('\n');
      assert.equal(lines.length, count);
      const isOrdered = lines.every((line, i) => line.endsWith(` line ${i}`));
      assert.equal(isOrdered, true);
    } finally {
      await logger.close();
      await removeTempDir(dir);
    }
  });

  test('flush settles while new lines keep arriving', async () => {
    const stream = new ControllableWritable();
    stream.hold = true;
    const buffered = new BufferedStream({ stream, flushInterval: HOUR_MS });
    buffered.write('first\n');
    const flushed = buffered.flush();
    buffered.write('second\n');
    stream.release();
    await flushed;
    stream.hold = false;
    stream.release();
    await buffered.close();
    assert.equal(stream.text(), 'first\nsecond\n');
  });

  test('strings and buffers keep their order', async () => {
    const stream = new ControllableWritable();
    const buffered = new BufferedStream({ stream, flushInterval: HOUR_MS });
    buffered.write('1');
    buffered.write(Buffer.from('2'));
    buffered.write('3');
    await buffered.close();
    assert.equal(stream.text(), '123');
  });

  test('data lost on a closed stream is reported once', async () => {
    const stream = new ControllableWritable();
    const buffered = new BufferedStream({
      stream,
      writeBuffer: 1,
      flushInterval: HOUR_MS,
    });
    const errors = [];
    buffered.on('error', (error) => {
      errors.push(error);
      buffered.write('logged from the error handler');
    });
    stream.destroy();
    buffered.write('lost');
    buffered.write('lost');
    await buffered.close();
    assert.equal(errors.length, 1);
  });

  test('write error without a listener is not silent', () => {
    const { status, stderr } = runScript(`
      const { Writable } = require('node:stream');
      const createStream = () => {
        const write = (chunk, encoding, callback) => {
          callback(new Error('disk full'));
        };
        const stream = new Writable({ write });
        process.nextTick(() => stream.emit('open'));
        return stream;
      };
      Logger.create({ path: dir, toStdout: [], createStream }).then(
        (logger) => {
          logger.console.info('line');
          logger.flush();
        },
      );
    `);
    assert.notEqual(status, 0);
    assert.match(stderr, /disk full/);
  });

  const crashScript = (ending) => `
    const options = { path: dir, toStdout: [], crash: 'flush' };
    process.on('exit', () => console.log('exit event'));
    Logger.create(options).then((logger) => {
      for (let i = 0; i < 5000; i++) logger.console.info('line', i);
      logger.console.info('last-line');
      ${ending}
    });
  `;

  const countLines = (log) => log.trimEnd().split('\n').length;

  test('crash flush saves lines and keeps exit status', () => {
    const cases = [
      { ending: '', status: 0 },
      { ending: 'process.exit(3);', status: 3 },
      { ending: `setImmediate(() => { throw new Error('x'); });`, status: 1 },
      { ending: `Promise.reject(new Error('x'));`, status: 1 },
    ];
    for (const { ending, status } of cases) {
      const result = runScript(crashScript(ending));
      assert.equal(result.status, status, ending);
      assert.equal(countLines(result.log), 5001, ending);
      assert.match(result.log, /last-line/);
    }
  });

  const isWindows = process.platform === 'win32';

  test('crash flush saves lines on signals', { skip: isWindows }, () => {
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGUSR2']) {
      const ending = `
        process.kill(process.pid, '${signal}');
        setTimeout(() => {}, 5000);
      `;
      const result = runScript(crashScript(ending));
      assert.equal(result.signal, signal);
      assert.equal(countLines(result.log), 5001);
    }
  });

  test('crash flush respects signal handlers', { skip: isWindows }, () => {
    const result = runScript(`
      process.once('SIGTERM', () => {
        setTimeout(() => {
          console.log('graceful');
          process.exit(7);
        }, 50);
      });
      ${crashScript(`process.kill(process.pid, 'SIGTERM');
        setTimeout(() => {}, 5000);`)}
    `);
    assert.equal(result.status, 7);
    assert.match(result.stdout, /graceful/);
    assert.equal(countLines(result.log), 5001);
  });

  test('crash flush removes process listeners on close', async () => {
    const dir = await createTempDir();
    const events = ['exit', 'SIGINT', 'SIGTERM', 'SIGUSR2'];
    const count = () => events.map((name) => process.listenerCount(name));
    const before = count();
    const options = fileOptions(dir, { crash: 'flush' });
    const logger1 = await Logger.create(options);
    const logger2 = await Logger.create({ ...options, workerId: 1 });
    const opened = before.map((value) => value + 1);
    assert.deepEqual(count(), opened);
    await logger1.close();
    assert.deepEqual(count(), opened);
    await logger2.close();
    assert.deepEqual(count(), before);
    await removeTempDir(dir);
  });

  test('close followed by open leaves logger working', async () => {
    const dir = await createTempDir();
    const logger = await Logger.create(fileOptions(dir));
    try {
      const closing = logger.close();
      const opening = logger.open();
      await Promise.all([closing, opening]);
      assert.equal(logger.active, true);
      logger.write('info', 0, ['reopened']);
      await logger.close();
      const names = await fsp.readdir(dir);
      const body = await fsp.readFile(path.join(dir, names[0]), 'utf8');
      assert.match(body, /reopened/);
    } finally {
      await logger.close();
      await removeTempDir(dir);
    }
  });

  test('unserializable json record falls back to text', async () => {
    const dir = await createTempDir();
    const logger = await Logger.create(fileOptions(dir, { json: true }));
    try {
      const circular = { name: 'loop' };
      circular.self = circular;
      logger.write('info', 0, [circular, 'text']);
      logger.write('info', 0, [{ big: 1n }]);
      await logger.close();
      const names = await fsp.readdir(dir);
      const body = await fsp.readFile(path.join(dir, names[0]), 'utf8');
      const records = body.trimEnd().split('\n').map(JSON.parse);
      assert.match(records[0].message, /Circular.*text/s);
      assert.match(records[1].message, /1n/);
    } finally {
      await logger.close();
      await removeTempDir(dir);
    }
  });

  test('disabled tags do not format', async () => {
    const dir = await createTempDir();
    const logger = await Logger.create(fileOptions(dir));
    let calls = 0;
    const value = {
      [util.inspect.custom]: () => {
        calls++;
        return 'inspected';
      },
    };
    try {
      logger.write('debug', 0, [value]);
      assert.equal(calls, 0);
      logger.write('info', 0, [value]);
      assert.equal(calls, 1);
    } finally {
      await logger.close();
      await removeTempDir(dir);
    }
  });

  test('stdout and file share one formatted message', async () => {
    const dir = await createTempDir();
    let stream = null;
    const createStream = () => {
      stream = new ControllableWritable();
      return stream;
    };
    const logger = await Logger.create(
      fileOptions(dir, { toStdout: ['info'], createStream }),
    );
    let calls = 0;
    const value = {
      [util.inspect.custom]: () => `shared-${++calls}`,
    };
    try {
      await captureStdout(async (chunks) => {
        logger.write('info', 0, [value]);
        await logger.flush();
        const output = chunks.join('');
        const time = stream.text().substring(11, 19);
        assert.match(output, /shared-1/);
        assert.match(stream.text(), /shared-1/);
        assert.equal(output.includes(time), true);
        assert.equal(calls, 1);
      });
    } finally {
      await logger.close();
      await removeTempDir(dir);
    }
  });

  test('json user fields cannot replace record metadata', async () => {
    const dir = await createTempDir();
    const logger = await Logger.create(fileOptions(dir, { json: true }));
    logger.on('error', () => {});
    try {
      logger.write('info', 0, [
        {
          timestamp: 'hacked',
          worker: 'nope',
          tag: 'nope',
          message: 'user',
          extra: 1,
        },
      ]);
      await new Promise((resolve) => {
        logger.flush(resolve);
      });
      await logger.close();
      const names = await fsp.readdir(dir);
      const body = await fsp.readFile(path.join(dir, names[0]), 'utf8');
      const record = JSON.parse(body);
      assert.equal(record.tag, 'info');
      assert.equal(record.worker, 'W0');
      assert.notEqual(record.timestamp, 'hacked');
      assert.equal(record.extra, 1);
    } finally {
      await logger.close().catch(() => {});
      await removeTempDir(dir);
    }
  });

  test('writes after close go to stdout only', async () => {
    const dir = await createTempDir();
    let stream = null;
    const createStream = () => {
      stream = new ControllableWritable();
      return stream;
    };
    const logger = await Logger.create(
      fileOptions(dir, { toStdout: ['info'], createStream }),
    );
    try {
      await captureStdout(async (chunks) => {
        const closing = logger.close();
        logger.write('info', 0, ['after-close']);
        await closing;
        assert.match(chunks.join(''), /after-close/);
        assert.equal(stream.text(), '');
      });
    } finally {
      await removeTempDir(dir);
    }
  });
});
