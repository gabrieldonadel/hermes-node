'use strict';

// The JavaScript side of internalBinding('blob') (see jsBindings in
// libjs/loader.js), which Node's lib/internal/blob.js is written against.
//
// Node keeps a Blob's parts in a native DataQueue. Here a handle is a list of
// Uint8Array parts. A part is never written to after the Blob constructor
// copies it, so slice() and nested Blobs share parts as subarrays, and every
// byte copy is a native TypedArray builtin.

const {
  ArrayBufferPrototypeSlice,
  ArrayPrototypePush,
  SafeMap,
  SafeWeakMap,
  TypedArrayPrototypeGetBuffer,
  TypedArrayPrototypeGetByteLength,
  TypedArrayPrototypeGetByteOffset,
  TypedArrayPrototypeSet,
  TypedArrayPrototypeSubarray,
  Uint8Array,
} = primordials;

// BlobHandle -> its parts, and BlobReader -> { parts, index }. Blob keeps its
// handle under a symbol that scripts can find, so neither object has the
// parts as a property: with them a script could rewrite the bytes of a Blob
// and of every Blob sliced from it.
const kParts = new SafeWeakMap();
const kReaders = new SafeWeakMap();

class BlobReader {
  // callback(status, buffer): 1 with the next part as an ArrayBuffer of its
  // own, 0 at the end. Nothing here can fail, so status is never negative.
  pull(callback) {
    const state = kReaders.get(this);
    if (state.index >= state.parts.length) {
      callback(0);
      return;
    }
    const part = state.parts[state.index++];
    const offset = TypedArrayPrototypeGetByteOffset(part);
    callback(1, ArrayBufferPrototypeSlice(
      TypedArrayPrototypeGetBuffer(part),
      offset,
      offset + TypedArrayPrototypeGetByteLength(part)));
  }
}

class BlobHandle {
  getReader() {
    const reader = new BlobReader();
    kReaders.set(reader, { parts: kParts.get(this), index: 0 });
    return reader;
  }

  slice(start, end) {
    const own = kParts.get(this);
    const parts = [];
    let position = 0;
    for (let i = 0; i < own.length && position < end; i++) {
      const part = own[i];
      const length = TypedArrayPrototypeGetByteLength(part);
      const from = start > position ? start - position : 0;
      const to = end - position < length ? end - position : length;
      if (from < to)
        ArrayPrototypePush(parts, TypedArrayPrototypeSubarray(part, from, to));
      position += length;
    }
    return createHandle(parts);
  }
}

function createHandle(parts) {
  const handle = new BlobHandle();
  kParts.set(handle, parts);
  return handle;
}

// sources: Uint8Arrays that the caller has already copied, and the handles of
// other Blobs.
function createBlob(sources, length) {
  const parts = [];
  for (let i = 0; i < sources.length; i++) {
    const source = sources[i];
    const sourceParts = kParts.get(source);
    if (sourceParts !== undefined) {
      for (let j = 0; j < sourceParts.length; j++)
        ArrayPrototypePush(parts, sourceParts[j]);
    } else if (TypedArrayPrototypeGetByteLength(source) !== 0) {
      ArrayPrototypePush(parts, source);
    }
  }
  return createHandle(parts);
}

// buffers: ArrayBuffers and ArrayBufferViews. Returns one ArrayBuffer.
function concat(buffers) {
  let total = 0;
  for (let i = 0; i < buffers.length; i++)
    total += buffers[i].byteLength;
  const result = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < buffers.length; i++) {
    const buffer = buffers[i];
    const view = buffer.buffer === undefined ?
      new Uint8Array(buffer) :
      new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    TypedArrayPrototypeSet(result, view, offset);
    offset += view.length;
  }
  return TypedArrayPrototypeGetBuffer(result);
}

// The blob: URL store behind URL.createObjectURL().
const dataObjects = new SafeMap();

function storeDataObject(id, handle, length, type) {
  dataObjects.set(id, [handle, length, type]);
}

function getDataObject(id) {
  return dataObjects.get(id);
}

function revokeObjectURL(id) {
  dataObjects.delete(id);
}

// File-backed blobs (fs.openAsBlob) are not implemented.
function createBlobFromFilePath() {
  throw new Error('fs.openAsBlob is not supported in hermes-node');
}

module.exports = {
  createBlob,
  createBlobFromFilePath,
  concat,
  getDataObject,
  revokeObjectURL,
  storeDataObject,
};
