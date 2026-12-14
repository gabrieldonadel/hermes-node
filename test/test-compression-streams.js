// RUN: %hermes-node %s | %FileCheck %s
// CompressionStream and DecompressionStream for deflate, deflate-raw and
// gzip, checked against zlib. The same script passes on Node.

'use strict';
const assert = require('assert');
const zlib = require('zlib');

async function bytes(stream) {
  return Buffer.from(await new Response(stream).arrayBuffer());
}

function through(data, transform) {
  return bytes(new Blob([data]).stream().pipeThrough(transform));
}

// 3 MB that compress to several input chunks and many output chunks.
const big = Buffer.alloc(3 * 1024 * 1024);
for (let i = 0; i < big.length; i += 4)
  big.writeUInt32LE((i * 2654435761) >>> 12, i);
const text = Buffer.from('hello world '.repeat(5000));

const kFormats = {
  'deflate': [zlib.deflateSync, zlib.inflateSync],
  'deflate-raw': [zlib.deflateRawSync, zlib.inflateRawSync],
  'gzip': [zlib.gzipSync, zlib.gunzipSync],
};

async function main() {
  for (const [format, [compress, decompress]] of Object.entries(kFormats)) {
    for (const data of [text, big, Buffer.alloc(0)]) {
      // What zlib compressed, DecompressionStream reads.
      const inflated = await through(compress(data), new DecompressionStream(format));
      assert(inflated.equals(data), `${format}: decompress ${data.length}`);
      // What CompressionStream wrote, zlib reads.
      const deflated = await through(data, new CompressionStream(format));
      assert(decompress(deflated).equals(data), `${format}: compress ${data.length}`);
    }
    // Both ends together.
    const stream = new Blob([text]).stream()
      .pipeThrough(new CompressionStream(format))
      .pipeThrough(new DecompressionStream(format));
    assert((await bytes(stream)).equals(text), `${format}: round trip`);
  }

  // The inflate() of ipa-resign's macos-adi.mjs, on a zlib fixture.
  {
    const inflate = async (input) => {
      const stream = new Blob([input]).stream().pipeThrough(new DecompressionStream('deflate'));
      return new Uint8Array(await new Response(stream).arrayBuffer());
    };
    const fixture = new Uint8Array(zlib.deflateSync(big, { level: 9 }));
    const out = await inflate(fixture);
    assert(out instanceof Uint8Array);
    assert.strictEqual(out.length, big.length);
    assert(Buffer.from(out.buffer, out.byteOffset, out.length).equals(big));
    // A subarray of a larger buffer, as the caller passes it.
    const padded = new Uint8Array(fixture.length + 20);
    padded.set(fixture, 10);
    const again = await inflate(padded.subarray(10, 10 + fixture.length));
    assert(Buffer.from(again.buffer).equals(big));
  }

  // Written a few bytes at a time through a writer.
  {
    const compressed = zlib.gzipSync(text);
    const ds = new DecompressionStream('gzip');
    const result = bytes(ds.readable);
    const writer = ds.writable.getWriter();
    for (let i = 0; i < compressed.length; i += 7)
      await writer.write(compressed.subarray(i, i + 7));
    await writer.close();
    assert((await result).equals(text));
  }

  // Corrupt and truncated input is an error, not short output.
  {
    const corrupt = through(Buffer.from([1, 2, 3, 4, 5]), new DecompressionStream('deflate'));
    await assert.rejects(corrupt, { name: 'TypeError', code: 'Z_DATA_ERROR' });
    const compressed = zlib.deflateSync(text);
    const truncated = through(
      compressed.subarray(0, compressed.length - 6), new DecompressionStream('deflate'));
    await assert.rejects(truncated, { name: 'TypeError', code: 'Z_BUF_ERROR' });
    // The adler32 trailer is checked.
    const damaged = Buffer.from(compressed);
    damaged[damaged.length - 1] ^= 0xff;
    await assert.rejects(
      through(damaged, new DecompressionStream('deflate')), { code: 'Z_DATA_ERROR' });
  }

  assert.throws(() => new DecompressionStream('lzma'), TypeError);
  assert.throws(() => new CompressionStream(), TypeError);

  console.log('PASS');
  // CHECK: PASS
}

main().catch((e) => console.log('FAIL', e && e.stack));
