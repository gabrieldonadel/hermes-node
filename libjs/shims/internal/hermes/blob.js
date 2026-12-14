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
  TypedArrayPrototypeGetBuffer,
  TypedArrayPrototypeGetByteLength,
  TypedArrayPrototypeGetByteOffset,
  TypedArrayPrototypeSet,
  TypedArrayPrototypeSubarray,
  Uint8Array,
} = primordials;

class BlobReader {
  constructor(parts) {
    this.parts = parts;
    this.index = 0;
  }

  // callback(status, buffer): 1 with the next part as an ArrayBuffer of its
  // own, 0 at the end. Nothing here can fail, so status is never negative.
  pull(callback) {
    if (this.index >= this.parts.length) {
      callback(0);
      return;
    }
    const part = this.parts[this.index++];
    const offset = TypedArrayPrototypeGetByteOffset(part);
    callback(1, ArrayBufferPrototypeSlice(
      TypedArrayPrototypeGetBuffer(part),
      offset,
      offset + TypedArrayPrototypeGetByteLength(part)));
  }
}

class BlobHandle {
  constructor(parts) {
    this.parts = parts;
  }

  getReader() {
    return new BlobReader(this.parts);
  }

  slice(start, end) {
    const parts = [];
    let position = 0;
    for (let i = 0; i < this.parts.length && position < end; i++) {
      const part = this.parts[i];
      const length = TypedArrayPrototypeGetByteLength(part);
      const from = start > position ? start - position : 0;
      const to = end - position < length ? end - position : length;
      if (from < to)
        ArrayPrototypePush(parts, TypedArrayPrototypeSubarray(part, from, to));
      position += length;
    }
    return new BlobHandle(parts);
  }
}

// sources: Uint8Arrays that the caller has already copied, and the handles of
// other Blobs.
function createBlob(sources, length) {
  const parts = [];
  for (let i = 0; i < sources.length; i++) {
    const source = sources[i];
    if (source instanceof BlobHandle) {
      for (let j = 0; j < source.parts.length; j++)
        ArrayPrototypePush(parts, source.parts[j]);
    } else if (TypedArrayPrototypeGetByteLength(source) !== 0) {
      ArrayPrototypePush(parts, source);
    }
  }
  return new BlobHandle(parts);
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
