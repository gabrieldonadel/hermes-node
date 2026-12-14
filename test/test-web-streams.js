// RUN: %hermes-node %s | %FileCheck %s
// WHATWG streams: the globals, require('stream/web') and the Node stream
// adapters. The same script passes on Node.

'use strict';
const assert = require('assert');
const { Readable, Writable } = require('stream');
const web = require('stream/web');

const kGlobals = [
  'ReadableStream', 'ReadableStreamDefaultReader', 'ReadableStreamBYOBReader',
  'ReadableStreamBYOBRequest', 'ReadableByteStreamController',
  'ReadableStreamDefaultController', 'TransformStream',
  'TransformStreamDefaultController', 'WritableStream',
  'WritableStreamDefaultWriter', 'WritableStreamDefaultController',
  'ByteLengthQueuingStrategy', 'CountQueuingStrategy', 'TextEncoderStream',
  'TextDecoderStream', 'CompressionStream', 'DecompressionStream',
];
for (const name of kGlobals) {
  assert.strictEqual(typeof globalThis[name], 'function', name);
  assert.strictEqual(web[name], globalThis[name], name);
  // Like Node, a global is a writable, non-enumerable data property once read.
  const desc = Object.getOwnPropertyDescriptor(globalThis, name);
  assert.strictEqual(desc.enumerable, false, name);
  assert.strictEqual(desc.configurable, true, name);
}

async function collect(readable) {
  const chunks = [];
  for await (const chunk of readable)
    chunks.push(chunk);
  return chunks;
}

function source(chunks) {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks)
        controller.enqueue(chunk);
      controller.close();
    },
  });
}

async function main() {
  // A default reader, and a locked stream.
  {
    const stream = source(['a', 'b']);
    const reader = stream.getReader();
    assert.strictEqual(stream.locked, true);
    assert.throws(() => stream.getReader(), { code: 'ERR_INVALID_STATE' });
    assert.deepStrictEqual(await reader.read(), { value: 'a', done: false });
    assert.deepStrictEqual(await reader.read(), { value: 'b', done: false });
    assert.deepStrictEqual(await reader.read(), { value: undefined, done: true });
    reader.releaseLock();
    assert.strictEqual(stream.locked, false);
  }

  // pull() with backpressure, and cancel().
  {
    let pulls = 0;
    let cancelled;
    const stream = new ReadableStream({
      pull(controller) {
        controller.enqueue(pulls++);
      },
      cancel(reason) {
        cancelled = reason;
      },
    }, new CountQueuingStrategy({ highWaterMark: 2 }));
    const reader = stream.getReader();
    assert.strictEqual((await reader.read()).value, 0);
    assert.strictEqual((await reader.read()).value, 1);
    await reader.cancel('enough');
    assert.strictEqual(cancelled, 'enough');
    assert(pulls <= 5, `pulled ${pulls} times`);
  }

  // An errored stream rejects its reads with the error.
  {
    const boom = new Error('boom');
    const stream = new ReadableStream({
      start(controller) {
        controller.error(boom);
      },
    });
    await assert.rejects(stream.getReader().read(), boom);
  }

  // TransformStream, pipeThrough and tee.
  {
    const upper = new TransformStream({
      transform(chunk, controller) {
        controller.enqueue(chunk.toUpperCase());
      },
      flush(controller) {
        controller.enqueue('!');
      },
    });
    const [one, two] = source(['a', 'b']).pipeThrough(upper).tee();
    assert.deepStrictEqual(await collect(one), ['A', 'B', '!']);
    assert.deepStrictEqual(await collect(two), ['A', 'B', '!']);
  }

  // WritableStream, pipeTo, and a sink that fails.
  {
    const written = [];
    let closed = false;
    const sink = new WritableStream({
      write(chunk) {
        written.push(chunk);
      },
      close() {
        closed = true;
      },
    });
    await source([1, 2, 3]).pipeTo(sink);
    assert.deepStrictEqual(written, [1, 2, 3]);
    assert.strictEqual(closed, true);

    const writer = new WritableStream({
      write() {
        throw new RangeError('full');
      },
    }).getWriter();
    await assert.rejects(writer.write('x'), RangeError);
    await assert.rejects(writer.closed, RangeError);
  }

  // pipeTo stops with the signal's reason, which is a DOMException.
  {
    const controller = new AbortController();
    const never = new ReadableStream({ pull() {} });
    const piped = never.pipeTo(new WritableStream(), { signal: controller.signal });
    controller.abort();
    await assert.rejects(piped, (err) => {
      assert(err instanceof DOMException);
      assert.strictEqual(err.name, 'AbortError');
      assert.strictEqual(err.code, 20);
      return true;
    });
  }

  // Byte streams: a BYOB reader fills a buffer of the size given. Node
  // detaches the caller's buffer; hermes-node leaves it attached (see
  // test-byte-stream-buffer-in-use.js), so that is not checked here.
  {
    const stream = new ReadableStream({
      type: 'bytes',
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3, 4, 5]));
        controller.close();
      },
    });
    const reader = stream.getReader({ mode: 'byob' });
    const buffer = new ArrayBuffer(4);
    const first = await reader.read(new Uint8Array(buffer));
    assert.deepStrictEqual([...first.value], [1, 2, 3, 4]);
    assert.strictEqual(first.value.buffer.byteLength, 4);
    const second = await reader.read(new Uint8Array(first.value.buffer));
    assert.deepStrictEqual([...second.value], [5]);
    const last = await reader.read(new Uint8Array(second.value.buffer));
    assert.strictEqual(last.done, true);
  }

  // A byte stream that answers byobRequest.
  {
    let next = 0;
    const stream = new ReadableStream({
      type: 'bytes',
      autoAllocateChunkSize: 8,
      pull(controller) {
        const view = controller.byobRequest.view;
        view[0] = next++;
        controller.byobRequest.respond(1);
        if (next === 3)
          controller.close();
      },
    });
    const bytes = [];
    for await (const chunk of stream)
      bytes.push(...chunk);
    assert.deepStrictEqual(bytes, [0, 1, 2]);
  }

  // ByteLengthQueuingStrategy sizes chunks by byteLength.
  {
    const strategy = new ByteLengthQueuingStrategy({ highWaterMark: 16 });
    assert.strictEqual(strategy.highWaterMark, 16);
    assert.strictEqual(strategy.size(new Uint8Array(5)), 5);
    let desired;
    new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(10));
        desired = controller.desiredSize;
      },
    }, strategy);
    assert.strictEqual(desired, 6);
  }

  // TextEncoderStream and TextDecoderStream, with a character split across
  // two chunks.
  {
    const encoded = await collect(source(['hé', 'llo']).pipeThrough(new TextEncoderStream()));
    assert.deepStrictEqual(Buffer.concat(encoded), Buffer.from('héllo'));
    const euro = Buffer.from('€');
    const decoded = await collect(
      source([euro.subarray(0, 1), euro.subarray(1)]).pipeThrough(new TextDecoderStream()));
    assert.strictEqual(decoded.join(''), '€');
  }

  // ReadableStream.from an async iterable.
  {
    async function* numbers() {
      yield 1;
      yield 2;
    }
    assert.deepStrictEqual(await collect(ReadableStream.from(numbers())), [1, 2]);
  }

  // Node streams to and from WHATWG streams.
  {
    const fromNode = Readable.toWeb(Readable.from([Buffer.from('ab'), Buffer.from('cd')]));
    assert(fromNode instanceof ReadableStream);
    assert.strictEqual(Buffer.concat(await collect(fromNode)).toString(), 'abcd');

    const toNode = Readable.fromWeb(source([Buffer.from('ef'), Buffer.from('gh')]));
    assert(toNode instanceof Readable);
    assert.strictEqual(Buffer.concat(await collect(toNode)).toString(), 'efgh');

    const chunks = [];
    const writable = Writable.toWeb(new Writable({
      write(chunk, encoding, callback) {
        chunks.push(chunk.toString());
        callback();
      },
    }));
    const writer = writable.getWriter();
    await writer.write(Buffer.from('ij'));
    await writer.close();
    assert.deepStrictEqual(chunks, ['ij']);
  }

  // The classes cannot be called without `new`, and the controllers cannot be
  // constructed at all.
  assert.throws(() => ReadableStream(), TypeError);
  assert.throws(() => new ReadableStreamDefaultController(), TypeError);
  assert.strictEqual(
    Object.prototype.toString.call(new ReadableStream()), '[object ReadableStream]');

  console.log('PASS');
  // CHECK: PASS
}

main().catch((e) => console.log('FAIL', e && e.stack));
