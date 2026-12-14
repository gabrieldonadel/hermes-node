// Copyright (c) Tzvetan Mikov.
//
// Minimal shim for internal/worker/js_transferable.
// The original depends on:
//   - internalBinding('messaging') (not implemented)
//   - internalBinding('symbols') (messaging_*_symbol)
//   - internal/webidl
//
// Worker threads are not supported. This shim provides the symbols used
// by fs/promises.js FileHandle class, Blob and the WHATWG streams, a no-op
// markTransferMode, and a structuredClone that throws: nothing can be cloned
// or transferred.

'use strict';

const kClone = Symbol('kClone');
const kDeserialize = Symbol('kDeserialize');
const kTransfer = Symbol('kTransfer');
const kTransferList = Symbol('kTransferList');

function markTransferMode() {}

function structuredClone() {
  const { lazyDOMException } = require('internal/util');
  throw lazyDOMException(
    'structuredClone is not supported in hermes-node', 'DataCloneError');
}

module.exports = {
  kClone,
  kDeserialize,
  kTransfer,
  kTransferList,
  markTransferMode,
  structuredClone,
};
