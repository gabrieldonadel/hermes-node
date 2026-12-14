// RUN: %hermes-node %s | %FileCheck %s
// A byte stream takes ownership of a chunk with ArrayBuffer.prototype.transfer.
// Hermes does not have it, and detaching a buffer here would free storage
// that an operation in progress may be writing to: the transfer hermes-node
// gives the streams copies, and the source buffer stays as it was. This reads
// a file into buffers that a byte stream is given while the reads are pending.
//
// The script also runs on Node, where the buffers are detached instead.

'use strict';
const assert = require('assert');
const fs = require('fs');

const SIZE = 64 * 1024;
const ROUNDS = 40;

function round(fd, expected) {
  return new Promise((resolve, reject) => {
    const buffer = new ArrayBuffer(SIZE);
    const view = new Uint8Array(buffer);
    let pending = 2;
    const done = () => {
      if (--pending === 0)
        resolve(buffer);
    };
    fs.read(fd, view, 0, SIZE, 0, (err, bytesRead) => {
      if (err)
        return reject(err);
      assert.strictEqual(bytesRead, expected);
      done();
    });
    // The read is in progress on the thread pool with a pointer into `buffer`.
    const stream = new ReadableStream({
      type: 'bytes',
      start(controller) {
        controller.enqueue(view);
        controller.close();
      },
    });
    stream.getReader().read().then(({ value }) => {
      assert.strictEqual(value.byteLength, SIZE);
      assert.notStrictEqual(value.buffer, buffer);
      // Garbage to collect, so freed storage would be handed out again.
      const churn = [];
      for (let i = 0; i < 16; i++)
        churn.push(new Uint8Array(SIZE).fill(i));
      done();
    }, reject);
  });
}

async function main() {
  const fd = fs.openSync(process.execPath, 'r');
  const expected = Buffer.alloc(SIZE);
  const length = fs.readSync(fd, expected, 0, SIZE, 0);
  assert(length > 0);
  for (let i = 0; i < ROUNDS; i++) {
    const buffer = await round(fd, length);
    // hermes-node: the caller's buffer is still attached and holds what was
    // read. On Node it was detached when the stream took it.
    if (process.versions.hermes !== undefined)
      assert.strictEqual(buffer.byteLength, SIZE);
    if (buffer.byteLength !== 0)
      assert(Buffer.from(buffer).equals(expected));
  }
  fs.closeSync(fd);

  // BYOB: the read fills a buffer of the same size, and the views the stream
  // hands out are never views of the caller's buffer.
  const stream = new ReadableStream({
    type: 'bytes',
    pull(controller) {
      const request = controller.byobRequest;
      request.view[0] = 7;
      request.respond(1);
    },
  });
  const mine = new ArrayBuffer(8);
  const { value } = await stream.getReader({ mode: 'byob' }).read(new Uint8Array(mine));
  assert.deepStrictEqual([...value], [7]);
  assert.strictEqual(value.buffer.byteLength, 8);
  assert.notStrictEqual(value.buffer, mine);

  console.log('PASS');
  // CHECK: PASS
}

main().catch((e) => console.log('FAIL', e && e.stack));
