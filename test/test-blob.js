// RUN: %hermes-node %s | %FileCheck %s
// Blob and File: the globals, require('buffer'), and as fetch bodies. The same
// script passes on Node.

'use strict';
const assert = require('assert');
const buffer = require('buffer');

async function main() {
  assert.strictEqual(buffer.Blob, Blob);
  assert.strictEqual(buffer.File, File);

  const blob = new Blob(
    ['hello ', new Uint8Array([119, 111, 114]), new Uint8Array([0, 108, 100, 0]).subarray(1, 3),
     new Blob(['!'])],
    { type: 'Text/Plain' });
  assert.strictEqual(blob.size, 12);
  assert.strictEqual(blob.type, 'text/plain');
  assert.strictEqual(await blob.text(), 'hello world!');
  assert.strictEqual(Object.prototype.toString.call(blob), '[object Blob]');

  const ab = await blob.arrayBuffer();
  assert(ab instanceof ArrayBuffer);
  assert.strictEqual(ab.byteLength, 12);
  assert.strictEqual(Buffer.from(ab).toString(), 'hello world!');
  const u8 = await blob.bytes();
  assert(u8 instanceof Uint8Array);
  assert.strictEqual(Buffer.from(u8).toString(), 'hello world!');

  // The parts are copied: writing to a source afterwards changes nothing.
  const source = new Uint8Array([1, 2, 3]);
  const copy = new Blob([source]);
  source[0] = 9;
  assert.deepStrictEqual([...await copy.bytes()], [1, 2, 3]);

  // slice() across the parts, with negative and out-of-range indexes.
  assert.strictEqual(await blob.slice(6).text(), 'world!');
  assert.strictEqual(await blob.slice(4, 8).text(), 'o wo');
  assert.strictEqual(await blob.slice(-6, -1).text(), 'world');
  assert.strictEqual(await blob.slice(3, 100).text(), 'lo world!');
  assert.strictEqual(blob.slice(8, 2).size, 0);
  assert.strictEqual(await blob.slice(2, 9).slice(1, 3).text(), 'lo');
  const typed = blob.slice(0, 5, 'Application/X-Test');
  assert.strictEqual(typed.type, 'application/x-test');
  assert.strictEqual(typed.size, 5);
  assert.strictEqual(blob.slice(0, 1).type, '');

  // stream() is a byte stream.
  const chunks = [];
  for await (const chunk of blob.stream()) {
    assert(chunk instanceof Uint8Array);
    chunks.push(chunk);
  }
  assert.strictEqual(Buffer.concat(chunks).toString(), 'hello world!');
  const reader = blob.stream().getReader({ mode: 'byob' });
  const { value } = await reader.read(new Uint8Array(4));
  assert.strictEqual(Buffer.from(value).toString(), 'hell');

  // 5 MB in and out.
  const large = Buffer.alloc(5 * 1024 * 1024, 'abcdefg');
  const largeBlob = new Blob([large.subarray(0, 1000), large.subarray(1000)]);
  assert.strictEqual(largeBlob.size, large.length);
  assert(Buffer.from(await largeBlob.arrayBuffer()).equals(large));
  assert(Buffer.from(await largeBlob.slice(999, 2001).arrayBuffer())
    .equals(large.subarray(999, 2001)));

  assert.strictEqual(new Blob().size, 0);
  assert.strictEqual(await new Blob([]).text(), '');
  assert.strictEqual(await new Blob([1, null, { toString: () => 'x' }]).text(), '1nullx');
  assert.strictEqual(await new Blob(['a\nb'], { endings: 'transparent' }).text(), 'a\nb');
  assert.throws(() => new Blob('abc'), { code: 'ERR_INVALID_ARG_TYPE' });
  assert.throws(() => new Blob([], { endings: 'other' }), { code: 'ERR_INVALID_ARG_VALUE' });

  // File
  const file = new File(['abc', blob.slice(0, 5)], 'a.txt', { type: 'text/plain', lastModified: 5 });
  assert(file instanceof Blob);
  assert.strictEqual(file.name, 'a.txt');
  assert.strictEqual(file.lastModified, 5);
  assert.strictEqual(file.size, 8);
  assert.strictEqual(file.type, 'text/plain');
  assert.strictEqual(await file.text(), 'abchello');
  assert.strictEqual(Object.prototype.toString.call(file), '[object File]');
  assert(new File([], 'now').lastModified > 1e12);

  // Blob, File and ReadableStream as Response and Request bodies.
  const response = new Response(blob);
  assert.strictEqual(response.headers.get('content-type'), 'text/plain');
  assert.strictEqual(await response.text(), 'hello world!');
  assert.strictEqual(await new Response(file).text(), 'abchello');
  assert.strictEqual(await new Response(blob.stream()).text(), 'hello world!');
  assert.strictEqual(new Response(blob.stream()).headers.get('content-type'), null);
  const request = new Request('http://localhost/', { method: 'POST', body: blob, duplex: 'half' });
  assert.strictEqual(request.headers.get('content-type'), 'text/plain');
  assert.strictEqual(await request.text(), 'hello world!');
  assert.strictEqual(await new Response(blob).clone().text(), 'hello world!');
  const locked = blob.stream();
  locked.getReader();
  assert.throws(() => new Response(locked), TypeError);

  // Body.blob()
  const body = await new Response('hi', { headers: { 'Content-Type': 'Text/Html' } }).blob();
  assert(body instanceof Blob);
  assert.strictEqual(body.type, 'text/html');
  assert.strictEqual(await body.text(), 'hi');
  assert.strictEqual((await new Response(new Uint8Array(3)).blob()).size, 3);

  // Nothing reachable from a Blob gives its stored bytes: with them a script
  // could change what the Blob, and every Blob sliced from it, reads back.
  {
    const original = new Blob(['secret-original']);
    const slice = original.slice(0, 6);
    const seen = new Set();
    const visit = (value, depth) => {
      if (value === null || (typeof value !== 'object' && typeof value !== 'function') ||
          seen.has(value) || depth > 4) {
        return;
      }
      seen.add(value);
      assert(!ArrayBuffer.isView(value) && !(value instanceof ArrayBuffer));
      for (const key of Reflect.ownKeys(value)) {
        const desc = Object.getOwnPropertyDescriptor(value, key);
        if ('value' in desc)
          visit(desc.value, depth + 1);
      }
    };
    for (const blob of [original, slice]) {
      for (const key of Object.getOwnPropertySymbols(blob)) {
        const handle = blob[key];
        visit(handle, 0);
        if (handle !== null && typeof handle === 'object' &&
            typeof handle.getReader === 'function') {
          visit(handle.getReader(), 0);
        }
      }
    }
    assert.strictEqual(await original.text(), 'secret-original');
    assert.strictEqual(await slice.text(), 'secret');
    assert.strictEqual(await new Blob([slice, original]).text(), 'secretsecret-original');
  }

  console.log('PASS');
  // CHECK: PASS
}

main().catch((e) => console.log('FAIL', e && e.stack));
