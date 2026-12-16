'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { BufferedStream } = require('..');
const { HOUR_MS, ControllableWritable } = require('./helpers.js');

test('flush callback runs after the writable accepts bytes', async () => {
  const stream = new ControllableWritable();
  stream.hold = true;
  const buffered = new BufferedStream({
    stream,
    writeBuffer: 1024 * 1024,
    flushInterval: HOUR_MS,
  });
  buffered.write(Buffer.from('one\n'));
  let called = false;
  const pending = new Promise((resolve, reject) => {
    buffered.flush((error) => {
      called = true;
      if (error) reject(error);
      else resolve();
    });
  });
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
  assert.equal(called, false);
  stream.release();
  await pending;
  assert.equal(stream.text(), 'one\n');
  await buffered.close();
});

test('writes at the threshold reach the writable', async () => {
  const stream = new ControllableWritable();
  const buffered = new BufferedStream({
    stream,
    writeBuffer: 8,
    flushInterval: HOUR_MS,
  });
  buffered.write(Buffer.from('12345'));
  assert.equal(stream.text(), '');
  buffered.write(Buffer.from('67890'));
  assert.equal(stream.text(), '1234567890');
  await buffered.close();
});

test('close flushes pending bytes and ends the writable', async () => {
  const stream = new ControllableWritable();
  const buffered = new BufferedStream({
    stream,
    writeBuffer: 1024,
    flushInterval: HOUR_MS,
  });
  buffered.write(Buffer.from('left\n'));
  await buffered.close();
  assert.equal(stream.text(), 'left\n');
  assert.equal(stream.ended, true);
});
