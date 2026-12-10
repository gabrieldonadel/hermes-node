// TLS implemented on top of the native memory-BIO engine.
//
// The engine (internalBinding('tls')) does the handshake and record crypto but
// performs no I/O. This module owns the pumping: ciphertext from the socket
// goes into the engine, ciphertext the engine produces goes out to the socket,
// and plaintext crosses the Duplex interface that callers see.
//
// Node does this natively instead: TLSWrap is both a StreamBase and a
// StreamListener on its parent stream. hermes-node has no StreamBase
// abstraction -- LibuvStreamBase is bound to a real uv_stream_t -- so
// Node's _tls_wrap.js cannot be used as-is here.
//
// The upside of pumping in JS is that the underlying stream only has to be a
// Duplex. `tls.connect({ socket })` over an arbitrary stream therefore works
// on the same code path as a plain TCP connection, which is what the
// lockdownd/usbmux flow for physical iOS devices needs.
'use strict';

var net = require('net');
var { Duplex } = require('stream');
var { Buffer } = require('buffer');
var {
  ERR_INVALID_ARG_TYPE,
  ERR_TLS_INVALID_CONTEXT,
  ERR_TLS_INVALID_PROTOCOL_VERSION,
} = require('internal/errors').codes;
var binding = internalBinding('tls');

var TlsEngine = binding.TlsEngine;
var STATUS = binding.status;

// Big enough for a TLS record (max ~16 KiB plus header and MAC overhead), so
// a single readCiphertext/readPlaintext call usually drains one record.
var CHUNK = 17 * 1024;

var DEFAULT_MIN_VERSION = 'TLSv1.2';
var DEFAULT_MAX_VERSION = 'TLSv1.3';

// --- secure contexts --------------------------------------------------------

/// One PEM value as the string the engine reads. Node takes a string, a
/// Buffer, a TypedArray or a DataView here; a pairing record read from a
/// plist carries its certificate and key as Buffers.
function pemToString(value, name) {
  if (typeof value === 'string')
    return value;
  if (ArrayBuffer.isView(value))
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength)
      .toString('utf8');
  throw new ERR_INVALID_ARG_TYPE(
    name, ['string', 'Buffer', 'TypedArray', 'DataView'], value);
}

/// `ca`: one PEM value or an array of them. Returns an array of strings, or
/// undefined when there is none, which selects the default roots.
function normalizeCa(value) {
  if (value === undefined || value === null)
    return undefined;
  var list = Array.isArray(value) ? value : [value];
  var out = [];
  for (var i = 0; i < list.length; i++)
    out.push(pemToString(list[i], 'options.ca'));
  return out.length ? out : undefined;
}

/// `cert` or `key`: one PEM value. Node also takes an array, for a server with
/// several identities, and `{ pem, passphrase }` objects for `key`. The engine
/// holds one certificate and one unencrypted key, so anything it could not
/// honour is refused here instead of being dropped. An encrypted key is
/// recognised by its PEM text and not by a `passphrase` beside it: a
/// passphrase given with an unencrypted key is harmless, as in Node, and an
/// encrypted key is refused however the passphrase was spelled.
function normalizeCredential(value, name) {
  if (value === undefined || value === null)
    return undefined;
  if (Array.isArray(value)) {
    if (value.length === 0)
      return undefined;
    if (value.length > 1)
      throw new Error('tls: more than one ' + name + ' is not supported');
    value = value[0];
  }
  if (name === 'key' && value !== null && typeof value === 'object' &&
      !ArrayBuffer.isView(value) && value.pem !== undefined)
    value = value.pem;
  var pem = pemToString(value, 'options.' + name);
  // "BEGIN ENCRYPTED PRIVATE KEY" (PKCS#8) or "Proc-Type: 4,ENCRYPTED".
  if (name === 'key' && pem.indexOf('ENCRYPTED') !== -1)
    throw new Error('tls: encrypted keys are not supported');
  return pem;
}

function optionalString(value, name) {
  if (value === undefined || value === null)
    return undefined;
  if (typeof value !== 'string')
    throw new ERR_INVALID_ARG_TYPE(name, 'string', value);
  return value;
}

/// `minVersion` or `maxVersion`. Any name Node knows passes; the engine then
/// raises a minimum below TLS 1.2 to its floor and refuses such a maximum.
function protocolVersion(value, which) {
  if (value === undefined || value === null)
    return undefined;
  if (value !== 'TLSv1' && value !== 'TLSv1.1' && value !== 'TLSv1.2' &&
      value !== 'TLSv1.3')
    throw new ERR_TLS_INVALID_PROTOCOL_VERSION(value, which);
  return value;
}

/// The credentials and protocol settings of a TLS connection, as
/// tls.createSecureContext() returns them.
///
/// Node's SecureContext wraps a native SSL_CTX in `context`. The engine here
/// builds its SSL_CTX per connection, so `context` is instead a frozen
/// snapshot of the settings that the engine is constructed from. As in Node,
/// it is taken when the context is created: changing the options object
/// afterwards has no effect, and neither has a Buffer that is overwritten.
/// Types and protocol names are checked here. Nothing is parsed, so malformed
/// PEM or an unknown cipher is reported when the TLSSocket is constructed and
/// not, as in Node, by createSecureContext().
var contextCount = 0;

function SecureContext(options) {
  if (!(this instanceof SecureContext))
    return new SecureContext(options);
  if (options === undefined || options === null)
    options = {};
  else if (typeof options !== 'object')
    throw new ERR_INVALID_ARG_TYPE('options', 'Object', options);
  // Dropping it would connect with no certificate and say nothing.
  if (options.pfx !== undefined && options.pfx !== null)
    throw new Error('tls: pfx is not supported');

  // Tells one context from another; https.Agent keys its pool on it.
  this._id = ++contextCount;
  this.context = Object.freeze({
    ca: normalizeCa(options.ca),
    cert: normalizeCredential(options.cert, 'cert'),
    key: normalizeCredential(options.key, 'key'),
    ciphers: optionalString(options.ciphers, 'options.ciphers'),
    minVersion: protocolVersion(options.minVersion, 'minimum'),
    maxVersion: protocolVersion(options.maxVersion, 'maximum'),
  });
}

function createSecureContext(options) {
  return new SecureContext(options);
}

/// The settings a TLSSocket's engine is built from. Node's precedence:
/// `options.secureContext` when there is one, and then `ca`, `cert`, `key`,
/// `ciphers`, `minVersion` and `maxVersion` beside it are ignored; otherwise
/// a context made from those options.
function contextSettings(options) {
  var secureContext = options.secureContext;
  if (!secureContext)
    return new SecureContext(options).context;
  // Node refuses anything that is not its own SecureContext, with this error.
  // An object from anywhere else has no meaning to the engine, and ignoring it
  // would connect without the caller's credentials.
  if (!(secureContext instanceof SecureContext))
    throw new ERR_TLS_INVALID_CONTEXT('context');
  return secureContext.context;
}

/// Set by connect() on its own copy of the options. A caller cannot name it,
/// so a TLSSocket constructed directly never has it.
var kFromConnect = Symbol('kFromConnect');

function TLSSocket(socket, options) {
  if (!(this instanceof TLSSocket))
    return new TLSSocket(socket, options);

  options = options || {};
  Duplex.call(this, { allowHalfOpen: true });

  this._tlsOptions = options;
  this._socket = socket;
  // TLS-PSK client. Node calls pskCallback with the server's identity hint
  // during the handshake; here it is called once, up front, with no hint.
  var psk = null;
  if (!options.isServer && typeof options.pskCallback === 'function') {
    psk = options.pskCallback(null);
    if (psk && (!ArrayBuffer.isView(psk.psk) || typeof psk.identity !== 'string'))
      throw new TypeError(
        'pskCallback must return { psk: Buffer | TypedArray | DataView, identity: string }');
    // The engine reads a Buffer.
    if (psk)
      psk = {
        psk: Buffer.from(psk.psk.buffer, psk.psk.byteOffset, psk.psk.byteLength),
        identity: psk.identity,
      };
  }
  // Who acts on the result of verifying the peer's certificate:
  //  - a server socket does, here, with `rejectUnauthorized` defaulting to
  //    true;
  //  - a client made by tls.connect() does. connect() marks its options with
  //    kFromConnect, and has made `rejectUnauthorized` a boolean that
  //    defaults to true;
  //  - a client constructed directly does not, whatever `rejectUnauthorized`
  //    says. That is Node: the check belongs to tls.connect(), and a bare
  //    TLSSocket is how a caller upgrades a stream to a peer it has already
  //    identified by other means, such as a paired iOS device.
  this._verifiesPeer = !!options.isServer || options[kFromConnect] === true;
  var context = contextSettings(options);
  this._engine = new TlsEngine({
    isServer: !!options.isServer,
    servername: options.servername || options.host || '',
    // For a client this also arms the engine's hostname check, so it is on
    // only when asked for, which connect() does by default.
    rejectUnauthorized: options.isServer
      ? options.rejectUnauthorized !== false
      : !!options.rejectUnauthorized,
    requestCert: !!options.requestCert,
    ca: context.ca,
    cert: context.cert,
    key: context.key,
    minVersion: context.minVersion,
    maxVersion: context.maxVersion,
    ciphers: context.ciphers,
    psk: psk ? psk.psk : undefined,
    pskIdentity: psk ? psk.identity : undefined,
  });

  this.authorized = false;
  this.authorizationError = null;
  this.encrypted = true;
  this._secureEstablished = false;
  this._pendingWrites = [];
  this._readingPaused = false;
  this._closed = false;

  var self = this;

  this._onSocketData = function(chunk) {
    self._receive(chunk);
  };
  this._onSocketEnd = function() {
    // A peer that disappears without close_notify is a truncation. Surface it
    // as end-of-stream rather than inventing an error: HTTP/1.1 responses
    // delimited by connection close rely on this.
    self.push(null);
  };
  this._onSocketError = function(err) {
    self.destroy(err);
  };
  this._onSocketClose = function() {
    if (!self._closed) {
      self._closed = true;
      self.push(null);
    }
  };

  socket.on('data', this._onSocketData);
  socket.on('end', this._onSocketEnd);
  socket.on('error', this._onSocketError);
  socket.on('close', this._onSocketClose);

  // Kick the handshake off. For a client this produces the ClientHello; for a
  // server it just reports WANT_READ until the peer speaks.
  this._step();
}

Object.setPrototypeOf(TLSSocket.prototype, Duplex.prototype);
Object.setPrototypeOf(TLSSocket, Duplex);

/// Move any ciphertext the engine has produced out to the socket.
TLSSocket.prototype._flushOutbound = function() {
  if (!this._socket || this._socket.destroyed)
    return;
  for (;;) {
    var buf = Buffer.allocUnsafe(CHUNK);
    var n = this._engine.readCiphertext(buf);
    if (n <= 0)
      break;
    this._socket.write(buf.subarray(0, n));
  }
};

/// Advance the handshake if needed, then flush whatever it produced.
TLSSocket.prototype._step = function() {
  if (this._secureEstablished) {
    this._flushOutbound();
    return true;
  }

  var status = this._engine.handshake();
  this._flushOutbound();

  if (status === STATUS.ERROR) {
    this.destroy(new Error(this._engine.lastError() || 'TLS handshake failed'));
    return false;
  }

  if (this._engine.isHandshakeComplete()) {
    this._secureEstablished = true;

    // A bare client leaves `authorized` false and `authorizationError` null,
    // as Node does: nothing has judged the peer.
    if (this._verifiesPeer) {
      var verifyError = this._engine.verifyError();
      this.authorized = !verifyError;
      this.authorizationError = verifyError || null;

      // This runs before the held-back writes below go out, so nothing is
      // sent to a peer that was rejected.
      if (verifyError && this._tlsOptions.rejectUnauthorized !== false) {
        var err = new Error(verifyError);
        err.code = 'CERT_' + String(verifyError).toUpperCase().replace(/[^A-Z0-9]+/g, '_');
        this.destroy(err);
        return false;
      }
    }

    // Writes issued before the handshake finished were held back; they can go
    // now, in order.
    var pending = this._pendingWrites;
    this._pendingWrites = [];
    for (var i = 0; i < pending.length; i++)
      this._writeNow(pending[i].chunk, pending[i].cb);

    // 'secureConnect' is tls.connect()'s event. A server socket emits it too
    // here, which Node's does not.
    if (this._verifiesPeer)
      this.emit('secureConnect');
    this.emit('secure');
  }

  return true;
};

/// Handle ciphertext arriving from the socket.
TLSSocket.prototype._receive = function(chunk) {
  if (this._engine.writeCiphertext(chunk) < 0) {
    this.destroy(new Error('TLS: failed to buffer incoming data'));
    return;
  }

  if (!this._step())
    return;
  if (!this._secureEstablished)
    return;

  this._drainPlaintext();
};

/// Pull all currently available plaintext out of the engine and push it to
/// the readable side.
TLSSocket.prototype._drainPlaintext = function() {
  for (;;) {
    var buf = Buffer.allocUnsafe(CHUNK);
    var res = this._engine.readPlaintext(buf);

    if (res.n > 0) {
      // A false return means the consumer wants us to stop; the socket's own
      // backpressure then keeps the rest buffered in the kernel.
      if (!this.push(buf.subarray(0, res.n)) && this._socket.pause) {
        this._readingPaused = true;
        this._socket.pause();
        return;
      }
      continue;
    }

    if (res.status === STATUS.WANT_READ)
      return; // need more ciphertext
    if (res.status === STATUS.CLOSED) {
      this.push(null);
      return;
    }
    if (res.status === STATUS.ERROR) {
      this.destroy(new Error(this._engine.lastError() || 'TLS read failed'));
      return;
    }
    return;
  }
};

TLSSocket.prototype._read = function() {
  if (this._readingPaused) {
    this._readingPaused = false;
    if (this._socket.resume)
      this._socket.resume();
  }
  // Records already buffered in the engine have to be delivered here:
  // without this a consumer that paused mid-record would stall, because no
  // further socket 'data' event is required to make progress.
  if (this._secureEstablished)
    this._drainPlaintext();
};

TLSSocket.prototype._writeNow = function(chunk, cb) {
  var offset = 0;
  while (offset < chunk.length) {
    var n = this._engine.writePlaintext(chunk.subarray(offset));
    if (n > 0) {
      offset += n;
      this._flushOutbound();
      continue;
    }
    // Negative values carry the status code negated.
    var status = -n;
    if (status === STATUS.WANT_READ) {
      // Mid-renegotiation: hold the remainder until more ciphertext arrives.
      this._pendingWrites.push({ chunk: chunk.subarray(offset), cb: cb });
      this._flushOutbound();
      return;
    }
    this._flushOutbound();
    var err = new Error(this._engine.lastError() || 'TLS write failed');
    if (cb) cb(err);
    else this.destroy(err);
    return;
  }
  this._flushOutbound();
  if (cb) cb();
};

TLSSocket.prototype._write = function(chunk, encoding, cb) {
  if (!Buffer.isBuffer(chunk))
    chunk = Buffer.from(chunk, encoding);

  if (!this._secureEstablished) {
    this._pendingWrites.push({ chunk: chunk, cb: cb });
    return;
  }
  this._writeNow(chunk, cb);
};

TLSSocket.prototype._final = function(cb) {
  try {
    this._engine.shutdown();
    this._flushOutbound();
    if (this._socket && this._socket.end)
      this._socket.end();
  } catch (e) {
    // Shutting down a connection that is already gone is not an error worth
    // propagating.
  }
  cb();
};

TLSSocket.prototype._destroy = function(err, cb) {
  this._closed = true;
  if (this._socket) {
    this._socket.removeListener('data', this._onSocketData);
    this._socket.removeListener('end', this._onSocketEnd);
    this._socket.removeListener('error', this._onSocketError);
    this._socket.removeListener('close', this._onSocketClose);
    if (this._socket.destroy)
      this._socket.destroy();
  }
  cb(err);
};

// --- introspection, mirroring tls.TLSSocket ------------------------------

TLSSocket.prototype.getProtocol = function() {
  return this._engine.getProtocol() || null;
};
TLSSocket.prototype.getCipher = function() {
  return this._engine.getCipher();
};
TLSSocket.prototype.getPeerCertificate = function() {
  return this._engine.getPeerCertificate();
};
TLSSocket.prototype.isSessionReused = function() {
  return false;
};
TLSSocket.prototype.getSession = function() {
  return undefined;
};
TLSSocket.prototype.getEphemeralKeyInfo = function() {
  return {};
};
TLSSocket.prototype.getFinished = function() {
  return undefined;
};
TLSSocket.prototype.getPeerFinished = function() {
  return undefined;
};
TLSSocket.prototype.setServername = function() {
  // SNI is fixed when the engine is constructed.
};

// http's client calls these on whatever socket an agent hands it, so they have
// to exist. Delegate the ones the underlying socket can answer.
TLSSocket.prototype.setNoDelay = function(enable) {
  if (this._socket && this._socket.setNoDelay)
    this._socket.setNoDelay(enable);
  return this;
};
TLSSocket.prototype.setKeepAlive = function(enable, delay) {
  if (this._socket && this._socket.setKeepAlive)
    this._socket.setKeepAlive(enable, delay);
  return this;
};
TLSSocket.prototype.setTimeout = function(msecs, cb) {
  if (this._socket && this._socket.setTimeout)
    this._socket.setTimeout(msecs, cb);
  return this;
};
TLSSocket.prototype.ref = function() {
  if (this._socket && this._socket.ref)
    this._socket.ref();
  return this;
};
TLSSocket.prototype.unref = function() {
  if (this._socket && this._socket.unref)
    this._socket.unref();
  return this;
};
TLSSocket.prototype.address = function() {
  return this._socket && this._socket.address ? this._socket.address() : {};
};

Object.defineProperty(TLSSocket.prototype, 'remoteAddress', {
  configurable: true,
  get: function() {
    return this._socket ? this._socket.remoteAddress : undefined;
  },
});
Object.defineProperty(TLSSocket.prototype, 'remotePort', {
  configurable: true,
  get: function() {
    return this._socket ? this._socket.remotePort : undefined;
  },
});
Object.defineProperty(TLSSocket.prototype, 'localAddress', {
  configurable: true,
  get: function() {
    return this._socket ? this._socket.localAddress : undefined;
  },
});
Object.defineProperty(TLSSocket.prototype, 'localPort', {
  configurable: true,
  get: function() {
    return this._socket ? this._socket.localPort : undefined;
  },
});

// --- connect --------------------------------------------------------------

/// tls.connect(options[, cb])
/// tls.connect(port[, host][, options][, cb])
function normalizeConnectArgs(args) {
  var options = {};
  var cb = null;
  var i = 0;

  if (typeof args[0] === 'number') {
    options.port = args[0];
    i = 1;
    if (typeof args[i] === 'string') {
      options.host = args[i];
      i++;
    }
  }
  if (args[i] && typeof args[i] === 'object') {
    var given = args[i];
    for (var k in given)
      options[k] = given[k];
    i++;
  }
  if (typeof args[i] === 'function')
    cb = args[i];

  return { options: options, cb: cb };
}

function connect() {
  var norm = normalizeConnectArgs(Array.prototype.slice.call(arguments));
  var options = norm.options;
  var cb = norm.cb;

  if (!options.servername && typeof options.host === 'string')
    options.servername = options.host;
  // Verification is on unless it is turned off, and `undefined` does not turn
  // it off. `options` is a copy, so the caller's object is left alone.
  options.rejectUnauthorized = options.rejectUnauthorized !== false;
  options[kFromConnect] = true;

  var socket = options.socket;
  var ownSocket = false;
  if (!socket) {
    if (options.path) {
      socket = net.connect({ path: options.path });
    } else {
      socket = net.connect({
        port: options.port,
        host: options.host || 'localhost',
        family: options.family,
        localAddress: options.localAddress,
        localPort: options.localPort,
      });
    }
    ownSocket = true;
  }

  var tlsSock;
  try {
    tlsSock = new TLSSocket(socket, options);
  } catch (e) {
    // Invalid options: do not leave the socket we opened without an owner.
    if (ownSocket)
      socket.destroy();
    throw e;
  }

  if (cb)
    tlsSock.once('secureConnect', cb);

  if (ownSocket) {
    // Nothing is sent until the TCP connection is up; the ClientHello the
    // engine already produced is buffered on the socket and flushed on
    // connect, so no extra sequencing is needed here. Surface connect errors.
    socket.once('connect', function() {
      tlsSock._step();
    });
  }

  return tlsSock;
}

function notImplemented(what) {
  return function() {
    throw new Error('tls: ' + what + ' is not implemented');
  };
}

module.exports = {
  TLSSocket: TLSSocket,
  connect: connect,
  SecureContext: SecureContext,
  createSecureContext: createSecureContext,
  // Server-side TLS is deliberately out of scope: nothing in this runtime's
  // intended use terminates TLS.
  createServer: notImplemented('createServer'),
  Server: notImplemented('Server'),
  createSecurePair: notImplemented('createSecurePair'),
  getCiphers: function() {
    return [];
  },
  rootCertificates: [],
  DEFAULT_ECDH_CURVE: 'auto',
  DEFAULT_MIN_VERSION: DEFAULT_MIN_VERSION,
  DEFAULT_MAX_VERSION: DEFAULT_MAX_VERSION,
  CLIENT_RENEG_LIMIT: 3,
  CLIENT_RENEG_WINDOW: 600,
};
