// RUN: %hermes-node %s | %FileCheck %s
// fetch() Range requests over plain HTTP, read with the WHATWG APIs: the path
// ipa-resign's macos-adi.mjs takes to pull a file out of Apple's Recovery
// image. Its helpers are copied here as they are written there. The same
// script passes on Node.

'use strict';
const assert = require('assert');
const http = require('http');
const zlib = require('zlib');

// The "image": a zlib stream between two runs of other bytes.
const original = Buffer.alloc(2 * 1024 * 1024);
for (let i = 0; i < original.length; i += 4)
  original.writeUInt32LE((i * 2246822519) >>> 10, i);
const compressed = zlib.deflateSync(original);
const kOffset = 1000;
const image = Buffer.concat([Buffer.alloc(kOffset, 1), compressed, Buffer.alloc(500, 2)]);

const server = http.createServer((req, res) => {
  if (req.url === '/echo') {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        body: Buffer.concat(chunks).toString(),
        type: req.headers['content-type'] || null,
        length: req.headers['content-length'] || null,
      }));
    });
    return;
  }
  if (req.url === '/accept-encoding') {
    res.end(req.headers['accept-encoding'] || '');
    return;
  }
  res.setHeader('Set-Cookie', ['session=abc123; Path=/', 'other=1; HttpOnly']);
  const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
  if (req.headers.cookie !== 'AssetToken=tok' || !range) {
    res.statusCode = req.url === '/hello' ? 200 : 403;
    res.end('hello');
    return;
  }
  // A Range request asks for the bytes as they are: a coded partial body
  // could not be decoded.
  if (req.headers['accept-encoding'] !== 'identity') {
    res.statusCode = 400;
    res.end(`Accept-Encoding: ${req.headers['accept-encoding']}`);
    return;
  }
  const start = Number(range[1]);
  const end = Number(range[2]);
  res.statusCode = 206;
  res.setHeader('Content-Range', `bytes ${start}-${end}/${image.length}`);
  res.end(image.subarray(start, end + 1));
});

// --- from macos-adi.mjs ---
function directTransport(fetchImpl = globalThis.fetch) {
  return async (url, { method = 'GET', headers = {}, body } = {}) => {
    const res = await fetchImpl(url, { method, headers: { 'User-Agent': 'InternetRecovery/1.0', ...headers }, body });
    return wrap(res, res.headers.getSetCookie?.() ?? splitSetCookie(res.headers.get('set-cookie')));
  };
}
function wrap(res, setCookies) {
  return {
    status: res.status,
    headers: res.headers,
    setCookies,
    bytes: async () => new Uint8Array(await res.arrayBuffer()),
  };
}
function splitSetCookie(v) {
  return v ? v.split(/,(?=\s*[A-Za-z0-9_-]+=)/) : [];
}
function randHex(n) {
  const b = crypto.getRandomValues(new Uint8Array(n));
  return Array.from(b, (x) => '0123456789ABCDEF'[x & 15]).join('');
}
async function httpRangeSource(url, token, transport = directTransport()) {
  const src = {
    size: null, fetched: 0, requests: 0,
    async read(off, n) {
      const res = await transport(url, {
        headers: { Cookie: `AssetToken=${token}`, Range: `bytes=${off}-${off + n - 1}` },
      });
      const data = await res.bytes();
      if (res.status !== 206) throw new Error(`server ignored the Range request (HTTP ${res.status})`);
      if (data.length !== n) throw new Error(`short range read at ${off}: ${data.length}/${n} bytes`);
      src.size = Number(res.headers.get('content-range').split('/').pop());
      src.fetched += n;
      src.requests += 1;
      return data;
    },
  };
  await src.read(0, 1); // learn the total size from Content-Range
  return src;
}
function blobSource(blob) {
  const src = {
    size: blob.size, fetched: 0, requests: 0,
    async read(off, n) {
      src.fetched += n;
      src.requests += 1;
      return new Uint8Array(await blob.slice(off, off + n).arrayBuffer());
    },
  };
  return src;
}
async function inflate(bytes) { // zlib (RFC 1950) — the adler32 trailer is checked
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
async function sha256(bytes) { return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)); }
const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
// --- end ---

async function main(base) {
  const transport = directTransport();
  const hello = await transport(`${base}/hello`);
  assert.strictEqual(new TextDecoder().decode(await hello.bytes()), 'hello');
  const session = hello.setCookies.map((c) => /^\s*session=([^;]+)/.exec(c)?.[1]).find(Boolean);
  assert.strictEqual(session, 'abc123');
  assert.match(randHex(16), /^[0-9A-F]{16}$/);

  const expected = require('crypto').createHash('sha256').update(original).digest('hex');
  for (const src of [
    await httpRangeSource(`${base}/image`, 'tok'),
    blobSource(new Blob([image])),
  ]) {
    assert.strictEqual(src.size, image.length);
    // One read of the whole stream, and one read that needs slicing.
    const whole = await src.read(kOffset, compressed.length);
    assert(whole instanceof Uint8Array);
    const out = await inflate(whole);
    assert.strictEqual(out.length, original.length);
    assert.strictEqual(hex(await sha256(out)), expected);
    const wider = await src.read(kOffset - 10, compressed.length + 20);
    const again = await inflate(wider.subarray(10, 10 + compressed.length));
    assert.strictEqual(hex(await sha256(again)), expected);
  }

  await assert.rejects(httpRangeSource(`${base}/image`, 'wrong'), /ignored the Range request \(HTTP 403\)/);

  // Blob and ReadableStream request bodies, and a Blob of the response.
  const echo = async (body, init) =>
    (await fetch(`${base}/echo`, { method: 'POST', body, ...init })).json();
  assert.deepStrictEqual(
    await echo(new Blob(['blob body'], { type: 'text/x-test' })),
    { body: 'blob body', type: 'text/x-test', length: '9' });
  assert.deepStrictEqual(
    await echo(new Blob(['stream body']).stream(), { duplex: 'half' }),
    { body: 'stream body', type: null, length: null });
  const blob = await (await fetch(`${base}/echo`, { method: 'POST', body: 'x' })).blob();
  assert.strictEqual(blob.type, 'application/json');
  assert.strictEqual(JSON.parse(await blob.text()).body, 'x');

  // Accept-Encoding: identity for a Range request, after the caller's own if
  // there is one, and the codings fetch decodes otherwise.
  const acceptEncoding = async (headers) =>
    (await fetch(`${base}/accept-encoding`, { headers })).text();
  assert.strictEqual(await acceptEncoding({ Range: 'bytes=0-1' }), 'identity');
  assert.strictEqual(
    await acceptEncoding({ 'Range': 'bytes=0-1', 'Accept-Encoding': 'gzip' }), 'gzip, identity');
  assert.match(await acceptEncoding({}), /^gzip, deflate/);
  assert.strictEqual(await acceptEncoding({ 'Accept-Encoding': 'br' }), 'br');

  // A ReadableStream body: one that has been read from is refused, one is not
  // locked until the body is read, and its chunks must be bytes.
  {
    const bytes = (...chunks) => new ReadableStream({
      start(controller) {
        for (const chunk of chunks)
          controller.enqueue(chunk);
        controller.close();
      },
    });
    const disturbed = bytes(new Uint8Array([1]), new Uint8Array([2]));
    const reader = disturbed.getReader();
    await reader.read();
    reader.releaseLock();
    assert.strictEqual(disturbed.locked, false);
    assert.throws(() => new Response(disturbed), TypeError);

    const locked = bytes(new Uint8Array([1]));
    locked.getReader();
    assert.throws(() => new Response(locked), TypeError);

    const fresh = bytes(new Uint8Array([104, 105]), new Uint8Array([33]));
    const response = new Response(fresh);
    assert.strictEqual(fresh.locked, false);
    assert.strictEqual(await response.text(), 'hi!');

    const strings = new Response(bytes('abc'));
    await assert.rejects(strings.text(), TypeError);
    const mixed = new Response(bytes(new Uint8Array([1]), new ArrayBuffer(1)));
    await assert.rejects(mixed.arrayBuffer(), TypeError);
  }

  console.log('PASS');
  // CHECK: PASS
}

server.listen(0, '127.0.0.1', () => {
  main(`http://127.0.0.1:${server.address().port}`)
    .catch((e) => console.log('FAIL', e && e.stack))
    .finally(() => server.close());
});
