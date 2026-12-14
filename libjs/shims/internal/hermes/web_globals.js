'use strict';

// Installs the WHATWG globals that are loaded when first used, as Node's
// lib/internal/bootstrap/web/exposed-wildcard.js and
// exposed-window-or-worker.js do: reading the global requires the module.
// Nothing here is loaded at startup.

const {
  defineReplaceableLazyAttribute,
  exposeLazyInterfaces,
} = require('internal/util');
const { ERR_INVALID_THIS } = require('internal/errors').codes;

exposeLazyInterfaces(
  globalThis, 'internal/hermes/messaging', ['DOMException']);

// Web Streams API
exposeLazyInterfaces(
  globalThis,
  'internal/webstreams/transformstream',
  ['TransformStream', 'TransformStreamDefaultController']);

exposeLazyInterfaces(
  globalThis,
  'internal/webstreams/writablestream',
  [
    'WritableStream', 'WritableStreamDefaultController',
    'WritableStreamDefaultWriter',
  ]);

exposeLazyInterfaces(
  globalThis,
  'internal/webstreams/readablestream',
  [
    'ReadableStream', 'ReadableStreamDefaultReader',
    'ReadableStreamBYOBReader', 'ReadableStreamBYOBRequest',
    'ReadableByteStreamController', 'ReadableStreamDefaultController',
  ]);

exposeLazyInterfaces(
  globalThis,
  'internal/webstreams/queuingstrategies',
  ['ByteLengthQueuingStrategy', 'CountQueuingStrategy']);

exposeLazyInterfaces(
  globalThis,
  'internal/webstreams/encoding',
  ['TextEncoderStream', 'TextDecoderStream']);

exposeLazyInterfaces(
  globalThis,
  'internal/webstreams/compression',
  ['CompressionStream', 'DecompressionStream']);

// File API
exposeLazyInterfaces(globalThis, 'internal/blob', ['Blob']);
exposeLazyInterfaces(globalThis, 'internal/file', ['File']);

// Web Crypto API
defineReplaceableLazyAttribute(
  globalThis,
  'internal/crypto/webcrypto',
  ['crypto'],
  false,
  function cryptoThisCheck() {
    if (this !== globalThis && this != null)
      throw new ERR_INVALID_THIS('nullish or must be the global object');
  },
);
exposeLazyInterfaces(
  globalThis, 'internal/crypto/webcrypto',
  ['Crypto', 'CryptoKey', 'SubtleCrypto']);
