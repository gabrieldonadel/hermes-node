// RUN: %hermes-node %s | %FileCheck %s
// CHECK: PASS
//
// Who verifies the server: tls.connect() does, a TLSSocket constructed
// directly does not.
//
// The expected events and the values of `authorized` and `authorizationError`
// are what Node 26 reports for the same calls against a tls.Server with the
// same certificates. Two things differ and are not asserted as Node has them:
// the error codes (Node's UNABLE_TO_VERIFY_LEAF_SIGNATURE and
// ERR_TLS_CERT_ALTNAME_INVALID are CERT_UNABLE_TO_GET_LOCAL_ISSUER_CERTIFICATE
// and CERT_HOSTNAME_MISMATCH here), and tls.connect() with
// `rejectUnauthorized: false`, which does not check the server's name here.
//
// The peer is a TLSSocket with `isServer: true` on a net server, as in
// test-tls-secure-context.js. Its certificate is for localhost and is signed
// by the CA in fixtures/tls, which no default root store contains.

'use strict';

var assert = require('assert');
var fs = require('fs');
var https = require('https');
var net = require('net');
var path = require('path');
var tls = require('tls');

function fixture(name) {
  return fs.readFileSync(path.join(__dirname, 'fixtures', 'tls', name)).toString();
}

var CA = fixture('ca-cert.pem');
var SERVER_CERT = fixture('server-cert.pem');
var SERVER_KEY = fixture('server-key.pem');

var UNTRUSTED = 'CERT_UNABLE_TO_GET_LOCAL_ISSUER_CERTIFICATE';
var MISMATCH = 'CERT_HOSTNAME_MISMATCH';

/// Start a server that asks for no client certificate. `onData(peer, chunk)`
/// runs for whatever a client gets through to it.
function startServer(onData, cb) {
  var server = net.createServer(function(raw) {
    var peer = new tls.TLSSocket(raw, {
      isServer: true,
      cert: SERVER_CERT,
      key: SERVER_KEY,
      // A server socket that requests no certificate still reports the
      // absence of one as a verification error.
      rejectUnauthorized: false,
    });
    peer.on('error', function() {});
    peer.on('data', function(chunk) {
      onData(peer, chunk);
    });
    raw.on('close', function() {
      server.emit('peerClosed');
    });
  });
  server.listen(0, '127.0.0.1', function() {
    cb(server, server.address().port);
  });
}

/// Run one client against a fresh echo server. The client writes before the
/// handshake, the way a caller does that upgrades a stream and carries on.
/// Resolves with:
///   { reply | error, events, authorized, authorizationError, received }
/// where `events` are the 'secure' and 'secureConnect' events in the order a
/// listener saw them and `received` is the plaintext that reached the server.
function exchange(makeClient) {
  return new Promise(function(resolve) {
    var received = '';
    startServer(
      function(peer, chunk) {
        received += chunk;
        peer.write('echo:' + chunk);
      },
      function(server, port) {
        var client = makeClient(port);
        var events = [];
        var settled = false;

        function finish(outcome) {
          if (settled)
            return;
          settled = true;
          outcome.events = events;
          outcome.authorized = client.authorized;
          outcome.authorizationError = client.authorizationError;
          // Read `received` only once the server has seen the connection go,
          // so that a rejected client is known to have sent nothing.
          server.once('peerClosed', function() {
            outcome.received = received;
            server.close(function() {
              resolve(outcome);
            });
          });
          client.destroy();
        }

        client.on('secure', function() {
          events.push('secure');
        });
        client.on('secureConnect', function() {
          events.push('secureConnect');
        });
        client.on('error', function(err) {
          finish({ error: err });
        });
        var reply = '';
        client.on('data', function(chunk) {
          reply += chunk;
          if (reply.length >= 'echo:ping'.length)
            finish({ reply: reply });
        });
        client.on('end', function() {
          finish({ error: new Error('connection closed before the reply') });
        });
        client.write('ping');
      });
  });
}

function bare(options) {
  return function(port) {
    return new tls.TLSSocket(net.connect(port, '127.0.0.1'), options);
  };
}

function connect(options) {
  return function(port) {
    return tls.connect(Object.assign({ port: port, host: '127.0.0.1' }, options));
  };
}

function summary(result) {
  return result.error ? 'error: ' + (result.error.code || result.error.message) : 'reply';
}

/// The handshake completed and data went both ways.
function assertExchanged(result, what) {
  assert.strictEqual(summary(result), 'reply', what);
  assert.strictEqual(result.reply, 'echo:ping', what);
  assert.strictEqual(result.received, 'ping', what);
}

/// The client was destroyed with `code` and nothing it wrote was sent.
function assertRejected(result, code, what) {
  assert.strictEqual(summary(result), 'error: ' + code, what);
  assert.strictEqual(result.received, '', what + ': nothing reaches a rejected server');
  assert.deepStrictEqual(result.events, [], what);
  assert.strictEqual(result.authorized, false, what);
}

// ---------- a TLSSocket constructed directly ----------

async function testBare() {
  // Whatever the certificate and whatever `rejectUnauthorized` says, the
  // handshake completes, only 'secure' is emitted, and the socket claims
  // nothing about the peer.
  var cases = [
    ['untrusted, rejectUnauthorized omitted', {}],
    ['untrusted, rejectUnauthorized true', { rejectUnauthorized: true }],
    ['untrusted, rejectUnauthorized false', { rejectUnauthorized: false }],
    ['trusted', { ca: CA, servername: 'localhost' }],
    ['trusted, rejectUnauthorized true',
      { ca: CA, servername: 'localhost', rejectUnauthorized: true }],
    ['servername mismatch', { ca: CA, servername: 'example.com' }],
    ['servername mismatch, rejectUnauthorized true',
      { ca: CA, servername: 'example.com', rejectUnauthorized: true }],
    ['secureContext', { secureContext: tls.createSecureContext({}) }],
  ];
  for (var i = 0; i < cases.length; i++) {
    var what = 'bare TLSSocket, ' + cases[i][0];
    var result = await exchange(bare(cases[i][1]));
    assertExchanged(result, what);
    assert.deepStrictEqual(result.events, ['secure'], what);
    assert.strictEqual(result.authorized, false, what);
    assert.strictEqual(result.authorizationError, null, what);
  }
}

// ---------- tls.connect ----------

async function testConnect() {
  var result;

  // An untrusted server is rejected by default, and `undefined` is the
  // default.
  var rejecting = [
    ['default', {}],
    ['rejectUnauthorized true', { rejectUnauthorized: true }],
    ['rejectUnauthorized undefined', { rejectUnauthorized: undefined }],
  ];
  for (var i = 0; i < rejecting.length; i++) {
    result = await exchange(connect(Object.assign({ servername: 'localhost' }, rejecting[i][1])));
    assertRejected(result, UNTRUSTED, 'tls.connect, untrusted, ' + rejecting[i][0]);
    assert.strictEqual(result.authorizationError, 'unable to get local issuer certificate');
  }

  // ... over a stream the caller supplies as well.
  result = await exchange(function(port) {
    return tls.connect({ socket: net.connect(port, '127.0.0.1'), servername: 'localhost' });
  });
  assertRejected(result, UNTRUSTED, 'tls.connect with socket, untrusted');

  // The caller's options object is not written to.
  var options = { servername: 'localhost' };
  result = await exchange(function(port) {
    options.port = port;
    options.host = '127.0.0.1';
    return tls.connect(options);
  });
  assertRejected(result, UNTRUSTED, 'tls.connect, options object');
  assert.strictEqual('rejectUnauthorized' in options, false);

  // `rejectUnauthorized: false` lets it through and says why it should not
  // have been.
  result = await exchange(connect({ servername: 'localhost', rejectUnauthorized: false }));
  assertExchanged(result, 'tls.connect, untrusted, rejectUnauthorized false');
  assert.deepStrictEqual(result.events, ['secureConnect', 'secure']);
  assert.strictEqual(result.authorized, false);
  assert.strictEqual(result.authorizationError, 'unable to get local issuer certificate');

  // A server that verifies.
  result = await exchange(connect({ ca: CA, servername: 'localhost' }));
  assertExchanged(result, 'tls.connect, trusted');
  assert.deepStrictEqual(result.events, ['secureConnect', 'secure']);
  assert.strictEqual(result.authorized, true);
  assert.strictEqual(result.authorizationError, null);

  // The right CA and the wrong name.
  result = await exchange(connect({ ca: CA, servername: 'example.com' }));
  assertRejected(result, MISMATCH, 'tls.connect, servername mismatch');
  assert.strictEqual(result.authorizationError, 'hostname mismatch');

  result = await exchange(
    connect({ ca: CA, servername: 'example.com', rejectUnauthorized: false }));
  assertExchanged(result, 'tls.connect, servername mismatch, rejectUnauthorized false');
  assert.deepStrictEqual(result.events, ['secureConnect', 'secure']);

  // The callback is a 'secureConnect' listener.
  await new Promise(function(resolve, reject) {
    startServer(function() {}, function(server, port) {
      var client = tls.connect(
        { port: port, host: '127.0.0.1', servername: 'localhost', ca: CA },
        function() {
          try {
            assert.strictEqual(this, client);
            assert.strictEqual(client.authorized, true);
          } catch (e) {
            reject(e);
            return;
          }
          client.destroy();
          server.close(resolve);
        });
      client.on('error', reject);
    });
  });
}

// ---------- https ----------

function testHttps() {
  return new Promise(function(resolve, reject) {
    var requests = 0;
    startServer(
      function(peer) {
        requests++;
        peer.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok');
      },
      function(server, port) {
        /// Resolves with the status code, or with the error.
        function get(options) {
          return new Promise(function(done) {
            var req = https.get(
              Object.assign({ host: 'localhost', port: port, path: '/' }, options),
              function(res) {
                res.resume();
                res.on('end', function() {
                  done(res.statusCode);
                });
              });
            req.on('error', done);
          });
        }

        (async function() {
          var outcome;

          // By default, and through an agent with no TLS options of its own.
          outcome = await get({});
          assert.strictEqual(outcome && outcome.code, UNTRUSTED, 'https, default');
          outcome = await get({ agent: new https.Agent() });
          assert.strictEqual(outcome && outcome.code, UNTRUSTED, 'https, plain agent');
          outcome = await get({ rejectUnauthorized: true });
          assert.strictEqual(outcome && outcome.code, UNTRUSTED, 'https, rejectUnauthorized true');
          outcome = await get({ ca: CA, servername: 'example.com' });
          assert.strictEqual(outcome && outcome.code, MISMATCH, 'https, servername mismatch');
          assert.strictEqual(requests, 0, 'no request reaches a rejected server');

          outcome = await get({ ca: CA });
          assert.strictEqual(outcome, 200, 'https, trusted');
          outcome = await get({ rejectUnauthorized: false });
          assert.strictEqual(outcome, 200, 'https, rejectUnauthorized false');
          outcome = await get({ agent: new https.Agent({ rejectUnauthorized: false }) });
          assert.strictEqual(outcome, 200, 'https, agent with rejectUnauthorized false');
          assert.strictEqual(requests, 3);
        })().then(function() {
          server.close(resolve);
        }, reject);
      });
  });
}

testBare()
  .then(testConnect)
  .then(testHttps)
  .then(function() {
    console.log('PASS');
  }, function(err) {
    console.error('FAIL: ' + (err && err.stack || err));
    process.exit(1);
  });
