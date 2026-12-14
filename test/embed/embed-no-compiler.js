// RUN: %hermes-node-embed-nocompile-test --globals %s | %FileCheck %s
// The web APIs in a host that has no source-to-bytecode compiler: hermes-node
// linked into an app that ships its own Hermes (lib/runtime/compile_stub.cpp),
// where vm.Script throws. Nothing that these APIs do at run time may compile
// source. Releasing a stream reader's lock did, for the RegExp of a second
// realm (internal/util SideEffectFreeRegExpPrototypeSymbolReplace).

var zlib = nodeRequire('zlib');
var vm = nodeRequire('vm');
var util = nodeRequire('util');
var internalUtil = nodeRequire('internal/util');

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

// A script's RegExp.prototype is not what the helpers use. While install()
// is in effect, every member that replace and split could look up throws.
var names = [
  'exec', 'flags', 'global', 'unicode', 'sticky', 'source', 'constructor',
  'dotAll', 'hasIndices', 'ignoreCase', 'multiline',
  Symbol.replace, Symbol.split, Symbol.match,
];
var originals = names.map(function(name) {
  return Object.getOwnPropertyDescriptor(RegExp.prototype, name);
});
var species = Object.getOwnPropertyDescriptor(RegExp, Symbol.species);
var touched = [];
function poison(name) {
  return {
    configurable: true,
    get: function() {
      touched.push(String(name));
      throw new Error(String(name) + ' was read');
    },
  };
}
function install() {
  names.forEach(function(name) {
    Object.defineProperty(RegExp.prototype, name, poison(name));
  });
  Object.defineProperty(RegExp, Symbol.species, poison('species'));
}
function restore() {
  names.forEach(function(name, i) {
    if (originals[i])
      Object.defineProperty(RegExp.prototype, name, originals[i]);
    else
      delete RegExp.prototype[name];
  });
  if (species)
    Object.defineProperty(RegExp, Symbol.species, species);
  else
    delete RegExp[Symbol.species];
}
function poisoned(fn) {
  install();
  try {
    return fn();
  } catch (e) {
    return 'threw: ' + e.message;
  } finally {
    restore();
  }
}

// The streams make the error of a released reader, and of a released writer,
// once, and keep it. These are the first releases in this process, so the
// regular expression that edits each stack runs here, under install().
var stream = new ReadableStream();
var reader = stream.getReader();
var pendingRead = reader.read();
var writer = new WritableStream().getWriter();
print('release', poisoned(function() {
  reader.releaseLock();
  writer.releaseLock();
  return 'ok';
}), 'touched [' + touched.join() + ']');
// CHECK-NEXT: release ok touched []

// The three helpers, with the results Node 24 gives for the same calls.
(function() {
  var exec = /(\d)(\w)/g;
  exec.lastIndex = 3;
  var match = poisoned(function() {
    return internalUtil.SideEffectFreeRegExpPrototypeExec(exec, '1a2b3c');
  });
  print('exec', JSON.stringify(match), match.index, exec.lastIndex);
  // CHECK-NEXT: exec ["3c","3","c"] 4 6

  var split = /(-)|,/;
  print('split', JSON.stringify(poisoned(function() {
    return internalUtil.SideEffectFreeRegExpPrototypeSymbolSplit(split, 'a,b-c', 4);
  })), JSON.stringify(poisoned(function() {
    return internalUtil.SideEffectFreeRegExpPrototypeSymbolSplit(split, 'a,b-c');
  })), JSON.stringify(poisoned(function() {
    return internalUtil.SideEffectFreeRegExpPrototypeSymbolSplit(/(?:)/u, 'a\u{1F600}b');
  })));
  // CHECK-NEXT: split ["a",null,"b","-"] ["a",null,"b","-","c"] ["a","😀","b"]

  // The expression that is used is a copy, so the caller's lastIndex is
  // neither read nor written.
  var replace = /(\d)/g;
  replace.lastIndex = 2;
  print('replace', poisoned(function() {
    return internalUtil.SideEffectFreeRegExpPrototypeSymbolReplace(replace, 'a1b2', '[$1]');
  }), poisoned(function() {
    return internalUtil.SideEffectFreeRegExpPrototypeSymbolReplace(
      replace, 'a1b2', function(m, digit) { return digit + digit; });
  }), poisoned(function() {
    return internalUtil.SideEffectFreeRegExpPrototypeSymbolReplace(/b/, 'abab', '-');
  }), replace.lastIndex, 'touched [' + touched.join() + ']');
  // CHECK-NEXT: replace a[1]b[2] a11b22 a-ab 2 touched []
})();

var text = Buffer.from('hello world '.repeat(2000));

Promise.allSettled([pendingRead, reader.closed, writer.closed])
  .then(function(results) {
    // Each is the TypeError of a released lock, with the lines of the stream
    // implementation taken out of its stack.
    print('released', results.map(function(r) {
      var e = r.reason;
      return e && (e.name + ':' + e.code + ':' +
        /internal\/webstreams/.test(e.stack));
    }).join(' '));
    // CHECK-NEXT: released TypeError:ERR_INVALID_STATE:false TypeError:ERR_INVALID_STATE:false TypeError:ERR_INVALID_STATE:false

    return new Response(
      bytes(new Uint8Array([1, 2]), new Uint8Array([3]))).arrayBuffer();
  }).then(function(buffer) {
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

    return new Response(bytes(Buffer.from('tee'))).text();
  }).then(function(body) {
    print('text', body, util.inspect(/x/g));
    // CHECK-NEXT: text tee /x/g
    hostDone(0);
  }).catch(fail);
