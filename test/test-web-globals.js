// RUN: %hermes-node %s | %FileCheck %s
// The web globals that are loaded when first used (internal/hermes/web_globals)
// are properties a script can replace, as in Node: assigning one works whether
// or not it has been read, none is enumerable, and reading one gives the same
// value each time. `crypto` is the one accessor, also as in Node.
//
// The same script passes on Node. One difference is not checked: before its
// first read or assignment such a property is an accessor here (Hermes has no
// lazy data properties) and a data property in Node.

'use strict';
const assert = require('assert');

const names = [
  'DOMException', 'ReadableStream', 'WritableStream', 'TransformStream',
  'ByteLengthQueuingStrategy', 'CountQueuingStrategy', 'TextEncoderStream',
  'TextDecoderStream', 'CompressionStream', 'DecompressionStream', 'Blob',
  'File', 'Crypto', 'CryptoKey', 'SubtleCrypto',
];

const enumerable = Object.keys(globalThis);
for (const name of names) {
  assert(Object.getOwnPropertyNames(globalThis).includes(name), name);
  assert(!enumerable.includes(name), name);
  const before = Object.getOwnPropertyDescriptor(globalThis, name);
  assert.strictEqual(before.enumerable, false, name);
  assert.strictEqual(before.configurable, true, name);
}

// Assigning a global that has not been read.
assert.strictEqual(Reflect.set(globalThis, 'WritableStream', 5), true);
assert.strictEqual(WritableStream, 5);
assert.deepStrictEqual(
  Object.getOwnPropertyDescriptor(globalThis, 'WritableStream'),
  { value: 5, writable: true, enumerable: false, configurable: true });
(function() {
  // Sloppy mode: a failed assignment would be silent here.
  TransformStream = 'mine';
})();
assert.strictEqual(globalThis.TransformStream, 'mine');
const web = require('stream/web');
assert.strictEqual(typeof web.WritableStream, 'function');
assert.strictEqual(typeof web.TransformStream, 'function');

// Reading one: a data property from then on, with the same value each time.
const first = ReadableStream;
assert.strictEqual(first, web.ReadableStream);
assert.deepStrictEqual(
  Object.getOwnPropertyDescriptor(globalThis, 'ReadableStream'),
  { value: first, writable: true, enumerable: false, configurable: true });
assert.strictEqual(ReadableStream, first);

// Assigning one that has been read, and deleting one.
globalThis.ReadableStream = 6;
assert.strictEqual(ReadableStream, 6);
assert.strictEqual(Reflect.set(globalThis, 'Blob', undefined), true);
assert.strictEqual(globalThis.Blob, undefined);
assert.strictEqual(delete globalThis.CompressionStream, true);
assert.strictEqual('CompressionStream' in globalThis, false);

// A polyfill's usual test and assignment.
if (typeof globalThis.DecompressionStream !== 'function')
  assert.fail('DecompressionStream is missing');
globalThis.DecompressionStream = class Mine {};
assert.strictEqual(DecompressionStream.name, 'Mine');

// An object that inherits from the global object gets its own property.
{
  const child = Object.create(globalThis);
  child.TextEncoderStream = 1;
  assert.strictEqual(Object.hasOwn(child, 'TextEncoderStream'), true);
  assert.strictEqual(typeof globalThis.TextEncoderStream, 'function');
}

// crypto: an enumerable accessor that cannot be assigned.
{
  const desc = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  assert.strictEqual(typeof desc.get, 'function');
  assert.strictEqual(desc.set, undefined);
  assert.strictEqual(desc.enumerable, true);
  assert.strictEqual(desc.configurable, true);
  assert(enumerable.includes('crypto'));
  assert.strictEqual(Reflect.set(globalThis, 'crypto', 5), false);
  assert.strictEqual(typeof crypto.getRandomValues, 'function');
}

// The lazy properties of modules behave the same way.
{
  const util = require('util');
  const desc = Object.getOwnPropertyDescriptor(util, 'TextEncoder');
  assert.strictEqual(desc.enumerable, true);
  const TextEncoder = util.TextEncoder;
  assert.deepStrictEqual(
    Object.getOwnPropertyDescriptor(util, 'TextEncoder'),
    { value: TextEncoder, writable: true, enumerable: true, configurable: true });
}

console.log('PASS');
// CHECK: PASS
