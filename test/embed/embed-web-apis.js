// RUN: %hermes-node-embed-test %s | %FileCheck %s
// The WHATWG streams, Blob and Web Crypto in a host-owned runtime. Node's
// globals are not installed there, so they come from require().

var zlib = nodeRequire('zlib');
var web = nodeRequire('stream/web');
var Blob = nodeRequire('buffer').Blob;
var webcrypto = nodeRequire('crypto').webcrypto;
var Buffer = nodeRequire('buffer').Buffer;

print('globals', typeof ReadableStream, typeof DecompressionStream, typeof crypto);
// CHECK: globals undefined undefined undefined

// Hermes' Promise reports a rejection that has no handler yet through the
// global setTimeout, and the streams reject promises that they mark as
// handled afterwards. A real host (React Native) has timers; this one gets
// Node's.
globalThis.setTimeout = nodeRequire('timers').setTimeout;

function fail(e) {
  print('FAIL', e && e.stack);
  hostDone(1);
}

function readAll(stream) {
  var reader = stream.getReader();
  var chunks = [];
  function next() {
    return reader.read().then(function(result) {
      if (result.done)
        return Buffer.concat(chunks);
      chunks.push(result.value);
      return next();
    });
  }
  return next();
}

var text = Buffer.from('hello world '.repeat(2000));
var stream = new Blob([zlib.deflateSync(text)]).stream()
  .pipeThrough(new web.DecompressionStream('deflate'));
readAll(stream).then(function(out) {
  print('inflate', out.length, out.equals(text));
  // CHECK-NEXT: inflate 24000 true
  return webcrypto.subtle.digest('SHA-256', Buffer.from('abc'));
}).then(function(digest) {
  print('digest', Buffer.from(digest).toString('hex').slice(0, 16));
  // CHECK-NEXT: digest ba7816bf8f01cfea
  print('random', webcrypto.getRandomValues(new Uint8Array(8)).length,
        webcrypto.randomUUID().length);
  // CHECK-NEXT: random 8 36
  hostDone(0);
}).catch(fail);
