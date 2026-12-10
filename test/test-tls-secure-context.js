// RUN: %hermes-node %s | %FileCheck %s
// CHECK: PASS
//
// tls.createSecureContext() and the `secureContext` option of tls.TLSSocket,
// tls.connect and https.
//
// hermes-node has no tls.Server, so the peer is a TLSSocket built with
// `isServer: true` on a plain net server. It asks for a client certificate and
// rejects a handshake without one, which is what lockdownd on an iOS device
// does. The certificates in fixtures/tls are an EC P-256 CA, a server
// certificate for localhost and a client certificate, both signed by that CA,
// and an unrelated self-signed certificate. They expire in 2126.

'use strict';

var assert = require('assert');
var fs = require('fs');
var https = require('https');
var net = require('net');
var path = require('path');
var tls = require('tls');

function fixture(name) {
  return fs.readFileSync(path.join(__dirname, 'fixtures', 'tls', name));
}

var CA = fixture('ca-cert.pem');
var SERVER_CERT = fixture('server-cert.pem');
var SERVER_KEY = fixture('server-key.pem');
var CLIENT_CERT = fixture('client-cert.pem');
var CLIENT_KEY = fixture('client-key.pem');
var OTHER_CA = fixture('other-cert.pem');

// getPeerCertificate().subject is OpenSSL's one-line form here, not the object
// Node returns.
var CLIENT_SUBJECT = '/CN=hermes-node test client';

function peerSubject(tlsSocket) {
  var certificate = tlsSocket.getPeerCertificate();
  return certificate ? certificate.subject : undefined;
}

/// Start a server that requires a client certificate signed by the test CA.
/// `onSecure(tlsSocket)` runs for each connection that completes its
/// handshake, `onError(err)` for each one that does not.
function startServer(onSecure, onError, cb) {
  var server = net.createServer(function(raw) {
    var peer = new tls.TLSSocket(raw, {
      isServer: true,
      // Strings, so that the server does not depend on what is under test.
      cert: SERVER_CERT.toString(),
      key: SERVER_KEY.toString(),
      ca: CA.toString(),
      requestCert: true,
      rejectUnauthorized: true,
    });
    peer.on('error', onError);
    peer.on('secure', function() {
      onSecure(peer);
    });
  });
  server.listen(0, '127.0.0.1', function() {
    cb(server, server.address().port);
  });
}

/// Run one handshake against a fresh server. `makeClient(port)` returns the
/// client TLSSocket. Resolves with what happened instead of rejecting, so a
/// test can expect either outcome:
///   { subject, protocol, cipher, authorized, reply }  the server accepted
///       the client and saw `subject` as its certificate's common name
///   { serverError } or { clientError }                it did not
function handshake(makeClient) {
  return new Promise(function(resolve) {
    var server;
    var client;
    var settled = false;
    var seen = {};

    function finish(result) {
      if (settled)
        return;
      settled = true;
      if (client)
        client.destroy();
      server.close(function() {
        resolve(result);
      });
    }

    startServer(
      function onSecure(peer) {
        seen.subject = peerSubject(peer);
        peer.on('data', function(chunk) {
          peer.write('echo:' + chunk);
        });
      },
      function onError(err) {
        finish({ serverError: err });
      },
      function(listening, port) {
        server = listening;
        try {
          client = makeClient(port);
        } catch (e) {
          finish({ clientError: e });
          return;
        }
        client.on('error', function(err) {
          finish({ clientError: err });
        });
        // 'secure' and not 'secureConnect', which only tls.connect() emits.
        client.on('secure', function() {
          client.write('ping');
        });
        var reply = '';
        client.on('data', function(chunk) {
          reply += chunk;
          if (reply.length < 'echo:ping'.length)
            return;
          finish({
            subject: seen.subject,
            protocol: client.getProtocol(),
            cipher: client.getCipher().name,
            authorized: client.authorized,
            reply: reply,
          });
        });
        client.on('end', function() {
          finish({ clientError: new Error('connection closed before the reply') });
        });
      });
  });
}

function describe(result) {
  var err = result.serverError || result.clientError;
  return err ? (result.serverError ? 'server: ' : 'client: ') + err.message : 'accepted';
}

function assertAccepted(result, what) {
  assert.strictEqual(describe(result), 'accepted', what);
  assert.strictEqual(result.subject, CLIENT_SUBJECT, what + ': client certificate seen by the server');
  assert.strictEqual(result.reply, 'echo:ping', what + ': data');
}

function assertRejected(result, what) {
  assert.notStrictEqual(describe(result), 'accepted', what);
}

// ---------- the SecureContext object ----------

function testShape() {
  var options = { cert: CLIENT_CERT, key: CLIENT_KEY, ca: [CA], ciphers: 'HIGH' };
  var context = tls.createSecureContext(options);

  assert.strictEqual(typeof tls.SecureContext, 'function');
  assert(context instanceof tls.SecureContext);
  assert(tls.createSecureContext() instanceof tls.SecureContext);
  assert.strictEqual(typeof context.context, 'object');
  assert.notStrictEqual(context.context, null);

  // The context is a snapshot: what happens to the options afterwards does
  // not reach it.
  var pem = context.context.cert;
  assert.strictEqual(pem, CLIENT_CERT.toString());
  options.cert = OTHER_CA;
  options.ciphers = 'NULL';
  assert.strictEqual(context.context.cert, pem);
  assert.strictEqual(context.context.ciphers, 'HIGH');

  assert.throws(function() {
    tls.createSecureContext({ cert: 42 });
  }, { code: 'ERR_INVALID_ARG_TYPE' });
  assert.throws(function() {
    tls.createSecureContext({ ca: [CA, {}] });
  }, { code: 'ERR_INVALID_ARG_TYPE' });
  assert.throws(function() {
    tls.createSecureContext({ ciphers: 1 });
  }, { code: 'ERR_INVALID_ARG_TYPE' });
  assert.throws(function() {
    tls.createSecureContext({ minVersion: 1.2 });
  }, { code: 'ERR_TLS_INVALID_PROTOCOL_VERSION' });
  assert.throws(function() {
    tls.createSecureContext({ maxVersion: 'TLSv9' });
  }, { code: 'ERR_TLS_INVALID_PROTOCOL_VERSION' });

  // Options the engine cannot honour are refused, not dropped.
  assert.throws(function() {
    tls.createSecureContext({ pfx: Buffer.from('x') });
  }, /pfx is not supported/);
  var encrypted = '-----BEGIN ENCRYPTED PRIVATE KEY-----\nAAAA\n' +
    '-----END ENCRYPTED PRIVATE KEY-----\n';
  assert.throws(function() {
    tls.createSecureContext({ cert: CLIENT_CERT, key: encrypted, passphrase: 'x' });
  }, /encrypted keys are not supported/);
  assert.throws(function() {
    tls.createSecureContext({ cert: CLIENT_CERT, key: { pem: encrypted, passphrase: 'x' } });
  }, /encrypted keys are not supported/);
  // A passphrase beside an unencrypted key is harmless, as in Node.
  tls.createSecureContext({ cert: CLIENT_CERT, key: CLIENT_KEY, passphrase: 'x' });

  // An https.Agent never pools connections made under different contexts.
  var agent = new https.Agent({ keepAlive: true });
  var where = { host: 'localhost', port: 443 };
  var one = tls.createSecureContext({ cert: CLIENT_CERT, key: CLIENT_KEY });
  var two = tls.createSecureContext({ cert: CLIENT_CERT, key: CLIENT_KEY });
  assert.strictEqual(
    agent.getName(Object.assign({ secureContext: one }, where)),
    agent.getName(Object.assign({ secureContext: one }, where)));
  assert.notStrictEqual(
    agent.getName(Object.assign({ secureContext: one }, where)),
    agent.getName(Object.assign({ secureContext: two }, where)));
  agent.destroy();

  // A secureContext that createSecureContext() did not make is refused, not
  // ignored. Before SecureContext was a class this was the shape it returned.
  var foreign = { context: { cert: CLIENT_CERT, key: CLIENT_KEY } };
  var socket = new net.Socket();
  assert.throws(function() {
    new tls.TLSSocket(socket, { secureContext: foreign });
  }, { code: 'ERR_TLS_INVALID_CONTEXT' });
  assert.throws(function() {
    tls.connect({ socket: socket, secureContext: foreign });
  }, { code: 'ERR_TLS_INVALID_CONTEXT' });
  socket.destroy();
}

// ---------- handshakes ----------

async function testHandshakes() {
  var result;

  // The server really does insist on a client certificate. Without this the
  // cases below would pass whether or not the client sent one.
  result = await handshake(function(port) {
    return tls.connect({ port: port, host: '127.0.0.1', ca: CA, servername: 'localhost' });
  });
  assertRejected(result, 'no client certificate');

  // new tls.TLSSocket(socket, { secureContext }), with the certificate and key
  // as Buffers and nowhere but in the context. This is the call that upgrades
  // a lockdownd session on a physical iOS device. The context has no `ca`
  // and need not: a TLSSocket constructed directly does not verify its peer
  // (test-tls-bare-socket.js).
  result = await handshake(function(port) {
    return new tls.TLSSocket(net.connect(port, '127.0.0.1'), {
      secureContext: tls.createSecureContext({ cert: CLIENT_CERT, key: CLIENT_KEY }),
    });
  });
  assertAccepted(result, 'TLSSocket with secureContext');

  // tls.connect({ socket, secureContext }) over an existing stream.
  result = await handshake(function(port) {
    return tls.connect({
      socket: net.connect(port, '127.0.0.1'),
      rejectUnauthorized: false,
      secureContext: tls.createSecureContext({ cert: CLIENT_CERT, key: CLIENT_KEY }),
    });
  });
  assertAccepted(result, 'tls.connect with socket and secureContext');

  // tls.connect({ port, secureContext }) with PEM strings, and `ca` from the
  // context verifying the server.
  result = await handshake(function(port) {
    return tls.connect({
      port: port,
      host: '127.0.0.1',
      servername: 'localhost',
      secureContext: tls.createSecureContext({
        cert: CLIENT_CERT.toString(),
        key: CLIENT_KEY.toString(),
        ca: CA.toString(),
      }),
    });
  });
  assertAccepted(result, 'tls.connect with port and secureContext');
  assert.strictEqual(result.authorized, true, 'ca from the secureContext verifies the server');

  // One context serves several connections.
  var shared = tls.createSecureContext({ cert: CLIENT_CERT, key: CLIENT_KEY, ca: [CA] });
  for (var i = 0; i < 2; i++) {
    result = await handshake(function(port) {
      return tls.connect({
        port: port,
        host: '127.0.0.1',
        servername: 'localhost',
        secureContext: shared,
      });
    });
    assertAccepted(result, 'shared secureContext, connection ' + i);
    assert.strictEqual(result.authorized, true);
  }

  // Without a secureContext the context comes from the options beside it, as
  // before, and those take Buffers as well as strings.
  result = await handshake(function(port) {
    return tls.connect({
      port: port,
      host: '127.0.0.1',
      servername: 'localhost',
      cert: CLIENT_CERT,
      key: CLIENT_KEY.toString(),
      ca: [CA],
    });
  });
  assertAccepted(result, 'top-level cert, key and ca');
  assert.strictEqual(result.authorized, true);
}

// ---------- precedence ----------

async function testPrecedence() {
  var result;

  // secureContext wins: the `ca`, `cert` and `key` beside it are not used. The
  // ones here would fail on their own -- an unrelated CA, and no usable pair.
  result = await handshake(function(port) {
    return tls.connect({
      port: port,
      host: '127.0.0.1',
      servername: 'localhost',
      ca: OTHER_CA,
      cert: OTHER_CA,
      secureContext: tls.createSecureContext({ cert: CLIENT_CERT, key: CLIENT_KEY, ca: CA }),
    });
  });
  assertAccepted(result, 'secureContext over top-level options');
  assert.strictEqual(result.authorized, true);

  // ... in both directions: a context without `ca` means the default roots,
  // even with a `ca` beside it that would have verified the server.
  result = await handshake(function(port) {
    return tls.connect({
      port: port,
      host: '127.0.0.1',
      servername: 'localhost',
      ca: CA,
      secureContext: tls.createSecureContext({ cert: CLIENT_CERT, key: CLIENT_KEY }),
    });
  });
  assert(result.clientError, 'top-level ca must not be used: ' + describe(result));

  // A context without a certificate sends none, whatever is beside it.
  result = await handshake(function(port) {
    return tls.connect({
      port: port,
      host: '127.0.0.1',
      servername: 'localhost',
      cert: CLIENT_CERT,
      key: CLIENT_KEY,
      secureContext: tls.createSecureContext({ ca: CA }),
    });
  });
  assertRejected(result, 'top-level cert and key must not be used');
}

// ---------- protocol versions and ciphers ----------

async function testSettings() {
  var credentials = { cert: CLIENT_CERT, key: CLIENT_KEY, ca: CA };
  function connectWith(settings) {
    return handshake(function(port) {
      return tls.connect({
        port: port,
        host: '127.0.0.1',
        servername: 'localhost',
        secureContext: tls.createSecureContext(Object.assign({}, credentials, settings)),
      });
    });
  }

  var result = await connectWith({});
  assertAccepted(result, 'default versions');
  assert.strictEqual(result.protocol, 'TLSv1.3');

  result = await connectWith({ maxVersion: 'TLSv1.2' });
  assertAccepted(result, 'maxVersion');
  assert.strictEqual(result.protocol, 'TLSv1.2');

  result = await connectWith({ minVersion: 'TLSv1.3' });
  assertAccepted(result, 'minVersion');
  assert.strictEqual(result.protocol, 'TLSv1.3');

  // `ciphers` selects among the TLS 1.2 suites. The two here are both ones
  // the server would accept, and neither is what it picks from the default
  // list for the other.
  var suites = ['ECDHE-ECDSA-AES128-GCM-SHA256', 'ECDHE-ECDSA-CHACHA20-POLY1305'];
  for (var i = 0; i < suites.length; i++) {
    result = await connectWith({ maxVersion: 'TLSv1.2', ciphers: suites[i] });
    assertAccepted(result, 'ciphers ' + suites[i]);
    assert.strictEqual(result.cipher, suites[i]);
  }

  // Settings the engine cannot honour are reported, not skipped.
  result = await connectWith({ maxVersion: 'TLSv1.1' });
  assert(result.clientError, 'maxVersion below the floor: ' + describe(result));
  assert.strictEqual(result.clientError.code, 'ERR_TLS_INVALID_PROTOCOL_VERSION');
  result = await connectWith({ ciphers: 'no-such-cipher' });
  assert(result.clientError, 'unknown cipher: ' + describe(result));
  assert.strictEqual(result.clientError.code, 'ERR_SSL_NO_CIPHER_MATCH');
}

// ---------- https ----------

/// A one-response HTTPS server with the same client certificate requirement.
function testHttps() {
  return new Promise(function(resolve, reject) {
    var subject;
    startServer(
      function onSecure(peer) {
        subject = peerSubject(peer);
        peer.once('data', function() {
          peer.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok');
        });
      },
      function onError(err) {
        reject(new Error('https server: ' + err.message));
      },
      function(server, port) {
        function get(options, next) {
          var req = https.get(Object.assign({ host: 'localhost', port: port, path: '/' }, options),
            function(res) {
              var body = '';
              res.on('data', function(chunk) { body += chunk; });
              res.on('end', function() {
                try {
                  assert.strictEqual(res.statusCode, 200);
                  assert.strictEqual(body, 'ok');
                  assert.strictEqual(subject, CLIENT_SUBJECT);
                } catch (e) {
                  reject(e);
                  return;
                }
                next();
              });
            });
          req.on('error', function(err) {
            reject(new Error('https client: ' + err.message));
          });
        }

        var context = tls.createSecureContext({ cert: CLIENT_CERT, key: CLIENT_KEY, ca: CA });
        // In the request options, then on an agent.
        get({ secureContext: context }, function() {
          subject = undefined;
          get({ agent: new https.Agent({ secureContext: context }) }, function() {
            server.close(resolve);
          });
        });
      });
  });
}

testShape();
testHandshakes()
  .then(testPrecedence)
  .then(testSettings)
  .then(testHttps)
  .then(function() {
    console.log('PASS');
  }, function(err) {
    console.error('FAIL: ' + (err && err.stack || err));
    process.exit(1);
  });
