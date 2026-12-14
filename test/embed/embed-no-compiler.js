// RUN: %hermes-node-embed-nocompile-test --globals %s | %FileCheck %s
// The web APIs in a host that has no source-to-bytecode compiler: hermes-node
// linked into an app that ships its own Hermes (lib/runtime/compile_stub.cpp),
// where vm.Script throws. Nothing that these APIs do at run time may compile
// source. Releasing a stream reader's lock did, for the RegExp of a second
// realm (internal/util SideEffectFreeRegExpPrototypeSymbolReplace).

var zlib = nodeRequire('zlib');
var vm = nodeRequire('vm');
var util = nodeRequire('util');

function fail(e) {
  print('FAIL', e && e.stack);
  hostDone(1);
}

function bytes() {
  var chunks = arguments;
  return new ReadableStream({
    start: function(controller) {
      for (var i = 0; i < chunks.length; i++)
        controller.enqueue(chunks[i]);
      controller.close();
    },
  });
}

// This host cannot compile: the rest of the test means nothing otherwise.
try {
  vm.runInThisContext('1 + 1');
  print('vm compiled');
} catch (e) {
  print('vm:', e.code, e.message);
}
// CHECK: vm: ERR_HERMES_NODE_NO_COMPILER Compiling to bytecode is not available in embedded hermes-node

// A script's RegExp.prototype is not what the streams use.
var names = ['exec', 'flags', 'global', 'unicode', 'sticky', 'source', Symbol.replace];
var originals = names.map(function(name) {
  return Object.getOwnPropertyDescriptor(RegExp.prototype, name);
});
var touched = 0;
function install() {
  names.forEach(function(name) {
    Object.defineProperty(RegExp.prototype, name, {
      configurable: true,
      get: function() {
        touched++;
        throw new Error('RegExp.prototype.' + String(name) + ' was read');
      },
    });
  });
}
function restore() {
  names.forEach(function(name, i) {
    Object.defineProperty(RegExp.prototype, name, originals[i]);
  });
}

var text = Buffer.from('hello world '.repeat(2000));

new Response(bytes(new Uint8Array([1, 2]), new Uint8Array([3]))).arrayBuffer()
  .then(function(buffer) {
    print('Response(stream).arrayBuffer', buffer.byteLength);
    // CHECK-NEXT: Response(stream).arrayBuffer 3

    // ipa-resign's macos-adi.mjs inflates what it downloads this way.
    var inflated = new Blob([zlib.deflateRawSync(text)]).stream()
      .pipeThrough(new DecompressionStream('deflate-raw'));
    return new Response(inflated).arrayBuffer();
  }).then(function(buffer) {
    print('Blob > DecompressionStream > Response', buffer.byteLength,
          Buffer.from(buffer).equals(text));
    // CHECK-NEXT: Blob > DecompressionStream > Response 24000 true

    // A reader and a writer whose lock is released reject `closed` with an
    // error whose stack is edited with a regular expression.
    var reader = bytes(new Uint8Array(1)).getReader();
    var writer = new WritableStream().getWriter();
    install();
    try {
      reader.releaseLock();
      writer.releaseLock();
    } finally {
      restore();
    }
    return Promise.allSettled([reader.closed, writer.closed]);
  }).then(function(results) {
    print('released',
          results.map(function(r) { return r.reason && r.reason.name; }).join(' '),
          'touched', touched);
    // CHECK-NEXT: released TypeError TypeError touched 0

    // The same with a pending read, and the stack keeps its other lines.
    var stream = new ReadableStream();
    var reader = stream.getReader();
    var read = reader.read();
    install();
    try {
      reader.releaseLock();
    } finally {
      restore();
    }
    return read.then(function() { return 'resolved'; }, function(e) {
      return e.name + ' ' + (typeof e.stack) + ' ' +
        /internal\/webstreams/.test(e.stack);
    });
  }).then(function(result) {
    print('pending read', result, 'touched', touched);
    // CHECK-NEXT: pending read TypeError string false touched 0

    return new Response(bytes(Buffer.from('tee'))).text();
  }).then(function(body) {
    var url = nodeRequire('url');
    print('text', body, url.fileURLToPath('file:///a%20b/c'),
          url.pathToFileURL('/a b/c').href,
          util.inspect(/x/g), 'a1b2'.split(/\d/).join('|'));
    // CHECK-NEXT: text tee /a b/c file:///a%20b/c /x/g a|b|
    hostDone(0);
  }).catch(fail);
