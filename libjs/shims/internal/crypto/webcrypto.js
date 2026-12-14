'use strict';

// Web Crypto for hermes-node: Crypto (globalThis.crypto and
// require('crypto').webcrypto), SubtleCrypto and CryptoKey.
//
// Node's lib/internal/crypto/webcrypto.js is written against Node's native
// crypto binding (KeyObjectHandle and the *Job classes), which hermes-node
// does not have. This implements the interface on the binding that
// libjs/shims/crypto.js uses, so the work is done by OpenSSL:
//
//   digest       SHA-1, SHA-256, SHA-384, SHA-512
//   HMAC         generateKey, importKey/exportKey (raw, jwk), sign, verify
//   AES-GCM,     generateKey, importKey/exportKey (raw, jwk), encrypt,
//   AES-CBC      decrypt
//   HKDF         importKey (raw), deriveBits, deriveKey
//   Ed25519      generateKey, importKey/exportKey (raw, spki, pkcs8, jwk),
//                sign, verify
//   X25519       generateKey, importKey/exportKey (raw, spki, pkcs8, jwk),
//                deriveBits, deriveKey
//   RSASSA-PKCS1-v1_5
//                importKey/exportKey (spki, pkcs8), sign, verify
//
// Everything else rejects with a NotSupportedError: ECDSA, ECDH, RSA-PSS,
// RSA-OAEP, PBKDF2, AES-CTR, AES-KW, Ed448, X448, RSA key generation, RSA
// jwk keys, wrapKey and unwrapKey.
//
// Differences from Node: an operation runs to completion on the calling
// thread before its promise is returned, and CryptoKey cannot be converted to
// or from a KeyObject.
//
// What a CryptoKey holds (its secret bytes or key handle, its usages, whether
// it is extractable, and the algorithm its operations use) is in a WeakMap
// that only this module has. The object that `key.algorithm` returns is a
// copy made for the caller.

const {
  ArrayBufferPrototypeSlice,
  ArrayFrom,
  ArrayIsArray,
  ArrayPrototypeIncludes,
  ArrayPrototypeSlice,
  MathCeil,
  ObjectDefineProperties,
  PromiseReject,
  PromiseResolve,
  ReflectApply,
  SafeSet,
  SafeWeakMap,
  StringPrototypeToUpperCase,
  SymbolIterator,
  SymbolToStringTag,
  TypedArrayPrototypeGetBuffer,
  TypedArrayPrototypeGetByteLength,
  TypedArrayPrototypeGetByteOffset,
  TypedArrayPrototypeGetSymbolToStringTag,
  TypedArrayPrototypeSet,
  TypedArrayPrototypeSubarray,
  Uint8Array,
} = primordials;

const {
  Cipher: _Cipher,
  Hash: _Hash,
  Hmac: _Hmac,
  diffieHellman: _diffieHellman,
  hkdf: _hkdf,
  keyExport: _keyExport,
  keyParse: _keyParse,
  keyRsaParams: _keyRsaParams,
  keyType: _keyType,
  randomFillSync: _randomFillSync,
  signOneShot: _signOneShot,
  timingSafeEqual: _timingSafeEqual,
  verifyOneShot: _verifyOneShot,
} = internalBinding('crypto');

const {
  codes: {
    ERR_ILLEGAL_CONSTRUCTOR,
    ERR_INVALID_ARG_TYPE,
    ERR_INVALID_THIS,
    ERR_MISSING_ARGS,
  },
} = require('internal/errors');
const {
  customInspectSymbol: kInspect,
  kEnumerableProperty,
  lazyDOMException,
} = require('internal/util');
const {
  isAnyArrayBuffer,
  isArrayBufferView,
} = require('internal/util/types');
const { Buffer } = require('buffer');

// CryptoKey -> { type, material, algorithm, extractable, usages, exposed }.
// `material` is the secret bytes of a 'secret' key and the binding's key
// handle of a 'public' or 'private' key. `algorithm` is what the operations
// read: { name, hash, length, modulusLength, publicExponent }, with `hash` a
// Web Crypto hash name. `exposed` is the object `key.algorithm` returns.
const kKeys = new SafeWeakMap();

// Web Crypto hash name -> OpenSSL digest name, HMAC block size in bits and
// JWK "alg" of an HMAC key.
const kHashes = {
  '__proto__': null,
  'SHA-1': { digest: 'sha1', block: 512, jwk: 'HS1' },
  'SHA-256': { digest: 'sha256', block: 512, jwk: 'HS256' },
  'SHA-384': { digest: 'sha384', block: 1024, jwk: 'HS384' },
  'SHA-512': { digest: 'sha512', block: 1024, jwk: 'HS512' },
};

// The canonical spelling of each algorithm name that is implemented.
const kAlgorithmNames = {
  '__proto__': null,
  'SHA-1': 'SHA-1',
  'SHA-256': 'SHA-256',
  'SHA-384': 'SHA-384',
  'SHA-512': 'SHA-512',
  'HMAC': 'HMAC',
  'AES-GCM': 'AES-GCM',
  'AES-CBC': 'AES-CBC',
  'HKDF': 'HKDF',
  'ED25519': 'Ed25519',
  'X25519': 'X25519',
  'RSASSA-PKCS1-V1_5': 'RSASSA-PKCS1-v1_5',
};

// The members of each algorithm's dictionaries, beside `name`. They are the
// only properties read from an algorithm argument.
const kAlgorithmMembers = {
  '__proto__': null,
  'SHA-1': [],
  'SHA-256': [],
  'SHA-384': [],
  'SHA-512': [],
  'HMAC': ['hash', 'length'],
  'AES-GCM': ['length', 'iv', 'additionalData', 'tagLength'],
  'AES-CBC': ['length', 'iv'],
  'HKDF': ['hash', 'salt', 'info'],
  'Ed25519': [],
  'X25519': ['public'],
  'RSASSA-PKCS1-v1_5': ['hash'],
};

// DER prefixes of the two curve25519 key types: an SPKI or PKCS#8 structure
// is the prefix followed by the 32 raw key bytes. `use` is the JWK "use" of
// a key of the type.
const kOkp = {
  '__proto__': null,
  'Ed25519': {
    type: 'ed25519',
    spki: '302a300506032b6570032100',
    pkcs8: '302e020100300506032b657004220420',
    publicUsages: ['verify'],
    privateUsages: ['sign'],
    use: 'sig',
  },
  'X25519': {
    type: 'x25519',
    spki: '302a300506032b656e032100',
    pkcs8: '302e020100300506032b656e04220420',
    publicUsages: [],
    privateUsages: ['deriveBits', 'deriveKey'],
    use: 'enc',
  },
};

const kAllUsages = [
  'encrypt', 'decrypt', 'sign', 'verify', 'deriveKey', 'deriveBits',
  'wrapKey', 'unwrapKey',
];

// The typed arrays getRandomValues() fills, by %TypedArray%.prototype
// [Symbol.toStringTag], which reads the array's internal slot.
const kIntegerTypedArrays = new SafeSet([
  'Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array',
  'Int32Array', 'Uint32Array', 'BigInt64Array', 'BigUint64Array',
]);

const kAesGcmTagLengths = [32, 64, 96, 104, 112, 120, 128];

function notSupported(message) {
  return lazyDOMException(message, 'NotSupportedError');
}

function dataError(message) {
  return lazyDOMException(message, 'DataError');
}

function operationError(message) {
  return lazyDOMException(message, 'OperationError');
}

// What the native binding threw, as the OperationError Web Crypto reports.
function operationFailed(cause) {
  return lazyDOMException(
    'The operation failed for an operation-specific reason',
    { name: 'OperationError', cause });
}

// { name, ...members } with the canonical name, from a string or a
// dictionary. The members are read one by one, as Web IDL converts a
// dictionary: inherited ones count and no other property is touched.
function normalizeAlgorithm(algorithm, argument) {
  const isDictionary = algorithm !== null && typeof algorithm === 'object';
  let name;
  if (typeof algorithm === 'string') {
    name = algorithm;
  } else if (isDictionary) {
    name = algorithm.name;
    if (name === undefined)
      throw new ERR_INVALID_ARG_TYPE(`${argument}.name`, 'string', name);
  } else {
    throw new ERR_INVALID_ARG_TYPE(
      argument, ['string', 'Object'], algorithm);
  }
  name = kAlgorithmNames[StringPrototypeToUpperCase(`${name}`)];
  if (name === undefined)
    throw notSupported('Unrecognized algorithm name');
  const result = { name };
  if (isDictionary) {
    const members = kAlgorithmMembers[name];
    for (let i = 0; i < members.length; i++) {
      const value = algorithm[members[i]];
      if (value !== undefined)
        result[members[i]] = value;
    }
  }
  return result;
}

// The Web Crypto name of a HashAlgorithmIdentifier.
function normalizeHash(hash, argument) {
  const name = normalizeAlgorithm(hash, argument).name;
  if (kHashes[name] === undefined)
    throw notSupported('Unrecognized algorithm name');
  return name;
}

// A BufferSource as a Uint8Array over the same bytes.
function toView(data, argument) {
  if (isAnyArrayBuffer(data))
    return new Uint8Array(data);
  if (isArrayBufferView(data))
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  throw new ERR_INVALID_ARG_TYPE(
    argument, ['ArrayBuffer', 'TypedArray', 'DataView'], data);
}

// A BufferSource as a Uint8Array with its own copy of the bytes.
function toBytes(data, argument) {
  const view = toView(data, argument);
  const copy = new Uint8Array(view.length);
  TypedArrayPrototypeSet(copy, view);
  return copy;
}

// The bytes of a Uint8Array (the binding returns Buffers) as an ArrayBuffer.
function toArrayBuffer(bytes) {
  const buffer = TypedArrayPrototypeGetBuffer(bytes);
  const offset = TypedArrayPrototypeGetByteOffset(bytes);
  const length = TypedArrayPrototypeGetByteLength(bytes);
  if (offset === 0 && buffer.byteLength === length)
    return buffer;
  return ArrayBufferPrototypeSlice(buffer, offset, offset + length);
}

function randomBytes(length) {
  const bytes = new Uint8Array(length);
  if (length !== 0)
    _randomFillSync(bytes, 0, length);
  return bytes;
}

function fromHex(hex) {
  const buf = Buffer.from(hex, 'hex');
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

function concatBytes(a, b) {
  const result = new Uint8Array(a.length + b.length);
  TypedArrayPrototypeSet(result, a);
  TypedArrayPrototypeSet(result, b, a.length);
  return result;
}

function toBase64Url(bytes) {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    .toString('base64url');
}

function fromBase64Url(string) {
  if (typeof string !== 'string')
    throw dataError('Invalid keyData');
  const buf = Buffer.from(string, 'base64url');
  const bytes = new Uint8Array(buf.length);
  TypedArrayPrototypeSet(bytes, buf);
  return bytes;
}

class CryptoKey {
  constructor() {
    throw new ERR_ILLEGAL_CONSTRUCTOR();
  }

  [kInspect](depth, options) {
    if (depth < 0)
      return this;
    const { inspect } = require('internal/util/inspect');
    return `CryptoKey ${inspect({
      type: this.type,
      extractable: this.extractable,
      algorithm: this.algorithm,
      usages: this.usages,
    }, {
      ...options,
      depth: options.depth == null ? null : options.depth - 1,
    })}`;
  }

  get type() {
    return getKey(this).type;
  }

  get extractable() {
    return getKey(this).extractable;
  }

  // The same object each time, as in Node. It is the caller's: nothing here
  // reads it back.
  get algorithm() {
    const internals = getKey(this);
    internals.exposed ??= exposeAlgorithm(internals.algorithm);
    return internals.exposed;
  }

  get usages() {
    return ArrayPrototypeSlice(getKey(this).usages);
  }
}

ObjectDefineProperties(CryptoKey.prototype, {
  type: kEnumerableProperty,
  extractable: kEnumerableProperty,
  algorithm: kEnumerableProperty,
  usages: kEnumerableProperty,
  [SymbolToStringTag]: {
    __proto__: null,
    configurable: true,
    value: 'CryptoKey',
  },
});

function getKey(key) {
  const internals = kKeys.get(key);
  if (internals === undefined)
    throw new ERR_INVALID_THIS('CryptoKey');
  return internals;
}

// The KeyAlgorithm dictionary of a key's algorithm.
function exposeAlgorithm(algorithm) {
  const exposed = { name: algorithm.name };
  if (algorithm.modulusLength !== undefined) {
    exposed.modulusLength = algorithm.modulusLength;
    exposed.publicExponent = toBytes(algorithm.publicExponent);
  }
  if (algorithm.length !== undefined)
    exposed.length = algorithm.length;
  if (algorithm.hash !== undefined)
    exposed.hash = { name: algorithm.hash };
  return exposed;
}

function createKey(type, material, algorithm, extractable, usages) {
  const key = { __proto__: CryptoKey.prototype };
  kKeys.set(key, {
    type,
    material,
    algorithm,
    extractable: !!extractable,
    usages,
    exposed: undefined,
  });
  return key;
}

// The requested usages, deduplicated in the order given. A SyntaxError when
// one is not valid for the key, or when a secret or private key would have
// none.
function checkUsages(usages, allowed, type) {
  const requested = new SafeSet();
  if (usages === null || typeof usages !== 'object' ||
      typeof usages[SymbolIterator] !== 'function') {
    throw new ERR_INVALID_ARG_TYPE('keyUsages', 'a sequence', usages);
  }
  for (const usage of usages) {
    if (!ArrayPrototypeIncludes(kAllUsages, usage)) {
      throw new TypeError(
        `The provided value '${usage}' is not a valid enum value of type ` +
        'KeyUsage.');
    }
    if (!ArrayPrototypeIncludes(allowed, usage)) {
      throw lazyDOMException(
        'Unsupported key usage for this key', 'SyntaxError');
    }
    requested.add(usage);
  }
  if (requested.size === 0 && type !== 'public') {
    throw lazyDOMException(
      'Usages cannot be empty when creating a key.', 'SyntaxError');
  }
  return ArrayFrom(requested);
}

// The internals of `key`, which must be a key of `algorithm` that allows
// `usage`.
function useKey(key, algorithm, usage) {
  const internals = kKeys.get(key);
  if (internals === undefined)
    throw new ERR_INVALID_ARG_TYPE('key', 'CryptoKey', key);
  if (internals.algorithm.name !== algorithm.name) {
    throw lazyDOMException(
      'Key algorithm mismatch', 'InvalidAccessError');
  }
  if (!ArrayPrototypeIncludes(internals.usages, usage)) {
    throw lazyDOMException(
      `Unable to use this key to ${usage}`, 'InvalidAccessError');
  }
  return internals;
}

function hmac(internals, data) {
  const h = new _Hmac();
  h.init(kHashes[internals.algorithm.hash].digest, internals.material);
  h.update(data);
  return h.digest();
}

// --- JWK ---------------------------------------------------------------------

// The members of a JWK being imported that every key type has: "kty", "use",
// "key_ops" and "ext". `use` is the "use" of the algorithm's keys.
function checkJwk(jwk, kty, use, extractable, usages) {
  if (jwk === null || typeof jwk !== 'object')
    throw new ERR_INVALID_ARG_TYPE('keyData', 'JsonWebKey', jwk);
  if (!jwk.kty)
    throw dataError('Invalid keyData');
  if (jwk.kty !== kty)
    throw dataError('Invalid JWK "kty" Parameter');
  if (usages.length !== 0 && jwk.use !== undefined && jwk.use !== use)
    throw dataError('Invalid JWK "use" Parameter');

  const keyOps = jwk.key_ops;
  if (keyOps !== undefined) {
    if (!ArrayIsArray(keyOps))
      throw new ERR_INVALID_ARG_TYPE('keyData.key_ops', 'Array', keyOps);
    // An operation may be listed once. Unknown ones are skipped.
    const seen = new SafeSet();
    for (let i = 0; i < keyOps.length; i++) {
      if (!ArrayPrototypeIncludes(kAllUsages, keyOps[i]))
        continue;
      if (seen.has(keyOps[i]))
        throw dataError('Duplicate key operation');
      seen.add(keyOps[i]);
    }
    for (let i = 0; i < usages.length; i++) {
      if (!seen.has(usages[i]))
        throw dataError('Key operations and usage mismatch');
    }
  }

  if (jwk.ext === false && extractable === true)
    throw dataError('JWK "ext" Parameter and extractable mismatch');
}

function checkJwkAlg(jwk, ...expected) {
  if (jwk.alg !== undefined && !ArrayPrototypeIncludes(expected, jwk.alg))
    throw dataError('JWK "alg" does not match the requested algorithm');
}

// --- Secret keys ------------------------------------------------------------

const kSecretUsages = {
  '__proto__': null,
  'HMAC': ['sign', 'verify'],
  'AES-GCM': ['encrypt', 'decrypt', 'wrapKey', 'unwrapKey'],
  'AES-CBC': ['encrypt', 'decrypt', 'wrapKey', 'unwrapKey'],
  'HKDF': ['deriveKey', 'deriveBits'],
};

function aesJwkAlg(name, bits) {
  return `A${bits}${name.slice(4)}`;
}

// The `length` member of HmacImportParams or HmacKeyGenParams: a number of
// bits that is a whole number of bytes. `zero` is the error for 0.
function checkHmacLength(length, dictionary, zero) {
  if (typeof length !== 'number' || length !== length >>> 0)
    throw new ERR_INVALID_ARG_TYPE(`${dictionary}.length`, 'number', length);
  if (length === 0)
    throw zero(`${dictionary}.length cannot be 0`);
  if (length % 8 !== 0)
    throw notSupported(`Unsupported ${dictionary}.length`);
}

// The algorithm of a secret key holding `bytes`. `algorithm.length` of an
// HMAC key has been checked.
function secretKeyAlgorithm(algorithm, bytes) {
  const bits = bytes.length * 8;
  switch (algorithm.name) {
    case 'HMAC':
      if (bits === 0)
        throw dataError('Zero-length key is not supported');
      if (algorithm.length !== undefined && algorithm.length !== bits)
        throw dataError('Invalid key length');
      return {
        name: 'HMAC',
        length: bits,
        hash: normalizeHash(algorithm.hash, 'algorithm.hash'),
      };
    case 'AES-GCM':
    case 'AES-CBC':
      if (bits !== 128 && bits !== 192 && bits !== 256)
        throw dataError('Invalid key length');
      return { name: algorithm.name, length: bits };
    default:
      return { name: 'HKDF' };
  }
}

function importSecretKey(format, keyData, algorithm, extractable, usages) {
  const { name } = algorithm;
  usages = checkUsages(usages, kSecretUsages[name], 'secret');
  if (name === 'HMAC' && algorithm.length !== undefined)
    checkHmacLength(algorithm.length, 'HmacImportParams', dataError);
  let bytes;
  let keyAlgorithm;
  if (format === 'raw') {
    bytes = toBytes(keyData, 'keyData');
    keyAlgorithm = secretKeyAlgorithm(algorithm, bytes);
  } else if (format === 'jwk' && name !== 'HKDF') {
    checkJwk(keyData, 'oct', name === 'HMAC' ? 'sig' : 'enc', extractable,
             usages);
    if (name === 'HMAC') {
      checkJwkAlg(
        keyData,
        kHashes[normalizeHash(algorithm.hash, 'algorithm.hash')].jwk);
    }
    bytes = fromBase64Url(keyData.k);
    keyAlgorithm = secretKeyAlgorithm(algorithm, bytes);
    if (name !== 'HMAC')
      checkJwkAlg(keyData, aesJwkAlg(name, keyAlgorithm.length));
  } else {
    throw notSupported(
      `Unable to import ${name} key with format ${format}`);
  }
  if (name === 'HKDF' && extractable) {
    throw lazyDOMException(
      'KDF keys are not extractable', 'SyntaxError');
  }
  return createKey('secret', bytes, keyAlgorithm, extractable, usages);
}

function generateSecretKey(algorithm, extractable, usages) {
  let bits;
  if (algorithm.name === 'HMAC') {
    const hash = normalizeHash(algorithm.hash, 'algorithm.hash');
    if (algorithm.length !== undefined)
      checkHmacLength(algorithm.length, 'HmacKeyGenParams', operationError);
    bits = algorithm.length === undefined ?
      kHashes[hash].block : algorithm.length;
  } else if (algorithm.name === 'HKDF') {
    throw notSupported('HKDF keys cannot be generated');
  } else {
    bits = algorithm.length;
    if (bits !== 128 && bits !== 192 && bits !== 256)
      throw operationError('Invalid key length');
  }
  usages = checkUsages(usages, kSecretUsages[algorithm.name], 'secret');
  const bytes = randomBytes(bits / 8);
  return createKey(
    'secret', bytes,
    secretKeyAlgorithm({ name: algorithm.name, hash: algorithm.hash }, bytes),
    extractable, usages);
}

// --- Asymmetric keys ---------------------------------------------------------

// The key handle of an SPKI (public) or PKCS#8 (private) structure. PKCS#8
// only: the binding's 'der' format also takes a PKCS#1 or SEC1 private key.
function parseKey(der, isPrivate) {
  try {
    return _keyParse(der, isPrivate ? 'pkcs8' : 'der', isPrivate);
  } catch {
    throw dataError('Invalid keyData');
  }
}

// A handle that holds the public key of `handle` and nothing else.
function publicHandle(handle) {
  return _keyParse(_keyExport(handle, false, 'der'), 'der', false);
}

function importOkpKey(format, keyData, algorithm, extractable, usages) {
  const { name } = algorithm;
  const okp = kOkp[name];
  let isPrivate = false;
  let handle;
  switch (format) {
    case 'raw': {
      checkUsages(usages, okp.publicUsages, 'public');
      const raw = toView(keyData, 'keyData');
      if (raw.length !== 32)
        throw dataError('Invalid keyData');
      handle = parseKey(concatBytes(fromHex(okp.spki), raw), false);
      break;
    }
    case 'spki':
      checkUsages(usages, okp.publicUsages, 'public');
      handle = parseKey(toView(keyData, 'keyData'), false);
      break;
    case 'pkcs8':
      isPrivate = true;
      checkUsages(usages, okp.privateUsages, 'private');
      handle = parseKey(toView(keyData, 'keyData'), true);
      break;
    case 'jwk': {
      if (keyData === null || typeof keyData !== 'object')
        throw new ERR_INVALID_ARG_TYPE('keyData', 'JsonWebKey', keyData);
      if (!keyData.kty)
        throw dataError('Invalid keyData');
      if (keyData.kty !== 'OKP')
        throw dataError('Invalid JWK "kty" Parameter');
      if (keyData.crv !== name)
        throw dataError('JWK "crv" Parameter and algorithm name mismatch');
      isPrivate = keyData.d !== undefined;
      const requested = checkUsages(
        usages, isPrivate ? okp.privateUsages : okp.publicUsages,
        isPrivate ? 'private' : 'public');
      checkJwk(keyData, 'OKP', okp.use, extractable, requested);
      if (name === 'Ed25519')
        checkJwkAlg(keyData, 'Ed25519', 'EdDSA');
      const publicBytes = fromBase64Url(keyData.x);
      if (publicBytes.length !== 32)
        throw dataError('Invalid keyData');
      if (isPrivate) {
        const privateBytes = fromBase64Url(keyData.d);
        if (privateBytes.length !== 32)
          throw dataError('Invalid keyData');
        handle = parseKey(
          concatBytes(fromHex(okp.pkcs8), privateBytes), true);
        if (!_timingSafeEqual(_keyExport(handle, false, 'raw'), publicBytes))
          throw dataError('Invalid keyData');
      } else {
        handle = parseKey(concatBytes(fromHex(okp.spki), publicBytes), false);
      }
      break;
    }
    default:
      throw notSupported(
        `Unable to import ${name} key with format ${format}`);
  }
  if (_keyType(handle) !== okp.type)
    throw dataError('Invalid key type');
  const type = isPrivate ? 'private' : 'public';
  usages = checkUsages(
    usages, isPrivate ? okp.privateUsages : okp.publicUsages, type);
  return createKey(type, handle, { name }, extractable, usages);
}

function generateOkpKeyPair(algorithm, extractable, usages) {
  const { name } = algorithm;
  const okp = kOkp[name];
  const all = checkUsages(
    usages, [...okp.publicUsages, ...okp.privateUsages], 'public');
  const privateUsages = [];
  const publicUsages = [];
  for (let i = 0; i < all.length; i++) {
    if (ArrayPrototypeIncludes(okp.privateUsages, all[i]))
      privateUsages.push(all[i]);
    else
      publicUsages.push(all[i]);
  }
  if (privateUsages.length === 0) {
    throw lazyDOMException(
      'Usages cannot be empty when creating a key.', 'SyntaxError');
  }
  // A curve25519 private key is 32 random bytes.
  const handle = parseKey(
    concatBytes(fromHex(okp.pkcs8), randomBytes(32)), true);
  return {
    publicKey: createKey(
      'public', publicHandle(handle), { name }, true, publicUsages),
    privateKey: createKey(
      'private', handle, { name }, extractable, privateUsages),
  };
}

function importRsaKey(format, keyData, algorithm, extractable, usages) {
  if (format !== 'spki' && format !== 'pkcs8') {
    throw notSupported(
      `Unable to import ${algorithm.name} key with format ${format}`);
  }
  const isPrivate = format === 'pkcs8';
  const type = isPrivate ? 'private' : 'public';
  usages = checkUsages(usages, isPrivate ? ['sign'] : ['verify'], type);
  const hash = normalizeHash(algorithm.hash, 'algorithm.hash');
  const handle = parseKey(toView(keyData, 'keyData'), isPrivate);
  if (_keyType(handle) !== 'rsa')
    throw dataError('Invalid key type');
  const params = _keyRsaParams(handle);
  return createKey(type, handle, {
    name: algorithm.name,
    modulusLength: params.modulusLength,
    publicExponent: toBytes(params.publicExponent),
    hash,
  }, extractable, usages);
}

function exportKey(format, key) {
  const internals = kKeys.get(key);
  if (internals === undefined)
    throw new ERR_INVALID_ARG_TYPE('key', 'CryptoKey', key);
  // 'InvalidAccessException' is the name Node gives this error.
  if (!internals.extractable) {
    throw lazyDOMException(
      'key is not extractable', 'InvalidAccessException');
  }
  const { type, material, algorithm } = internals;
  const unsupported = () => notSupported(
    `Unable to export ${algorithm.name} ${type} key using ${format} format`);

  if (type === 'secret') {
    if (format === 'raw')
      return toArrayBuffer(toBytes(material));
    if (format !== 'jwk')
      throw unsupported();
    return {
      key_ops: ArrayPrototypeSlice(internals.usages),
      ext: true,
      kty: 'oct',
      k: toBase64Url(material),
      alg: algorithm.name === 'HMAC' ?
        kHashes[algorithm.hash].jwk :
        aesJwkAlg(algorithm.name, algorithm.length),
    };
  }

  const okp = kOkp[algorithm.name];
  switch (format) {
    case 'spki':
      if (type !== 'public')
        throw unsupported();
      return toArrayBuffer(_keyExport(material, false, 'der'));
    case 'pkcs8':
      if (type !== 'private')
        throw unsupported();
      return toArrayBuffer(_keyExport(material, true, 'der'));
    case 'raw':
      if (okp === undefined || type !== 'public')
        throw unsupported();
      return toArrayBuffer(_keyExport(material, false, 'raw'));
    case 'jwk': {
      if (okp === undefined)
        throw unsupported();
      const jwk = {
        key_ops: ArrayPrototypeSlice(internals.usages),
        ext: true,
        crv: algorithm.name,
      };
      if (algorithm.name === 'Ed25519')
        jwk.alg = 'Ed25519';
      if (type === 'private')
        jwk.d = toBase64Url(_keyExport(material, true, 'raw'));
      jwk.x = toBase64Url(_keyExport(material, false, 'raw'));
      jwk.kty = 'OKP';
      return jwk;
    }
    default:
      throw unsupported();
  }
}

// --- Operations --------------------------------------------------------------

function digest(algorithm, data) {
  const name = normalizeHash(algorithm, 'algorithm');
  const h = new _Hash(kHashes[name].digest);
  h.update(toView(data, 'data'));
  return toArrayBuffer(h.digest());
}

function importKey(format, keyData, algorithm, extractable, usages) {
  algorithm = normalizeAlgorithm(algorithm, 'algorithm');
  if (format !== 'raw' && format !== 'spki' && format !== 'pkcs8' &&
      format !== 'jwk') {
    throw new TypeError(
      `The provided value '${format}' is not a valid enum value of type ` +
      'KeyFormat.');
  }
  if (kSecretUsages[algorithm.name] !== undefined)
    return importSecretKey(format, keyData, algorithm, extractable, usages);
  if (kOkp[algorithm.name] !== undefined)
    return importOkpKey(format, keyData, algorithm, extractable, usages);
  if (algorithm.name === 'RSASSA-PKCS1-v1_5')
    return importRsaKey(format, keyData, algorithm, extractable, usages);
  throw notSupported(`${algorithm.name} keys cannot be imported`);
}

function generateKey(algorithm, extractable, usages) {
  algorithm = normalizeAlgorithm(algorithm, 'algorithm');
  if (kSecretUsages[algorithm.name] !== undefined)
    return generateSecretKey(algorithm, extractable, usages);
  if (kOkp[algorithm.name] !== undefined)
    return generateOkpKeyPair(algorithm, extractable, usages);
  throw notSupported(`${algorithm.name} keys cannot be generated`);
}

function sign(algorithm, key, data) {
  algorithm = normalizeAlgorithm(algorithm, 'algorithm');
  const internals = useKey(key, algorithm, 'sign');
  data = toView(data, 'data');
  switch (algorithm.name) {
    case 'HMAC':
      return toArrayBuffer(hmac(internals, data));
    case 'Ed25519':
      return toArrayBuffer(_signOneShot(internals.material, null, data));
    case 'RSASSA-PKCS1-v1_5':
      return toArrayBuffer(_signOneShot(
        internals.material, kHashes[internals.algorithm.hash].digest, data));
    default:
      throw notSupported(`${algorithm.name} cannot sign`);
  }
}

function verify(algorithm, key, signature, data) {
  algorithm = normalizeAlgorithm(algorithm, 'algorithm');
  const internals = useKey(key, algorithm, 'verify');
  signature = toView(signature, 'signature');
  data = toView(data, 'data');
  switch (algorithm.name) {
    case 'HMAC': {
      const expected = hmac(internals, data);
      return expected.length === signature.length &&
        _timingSafeEqual(expected, signature);
    }
    case 'Ed25519':
      return _verifyOneShot(internals.material, null, data, signature);
    case 'RSASSA-PKCS1-v1_5':
      return _verifyOneShot(
        internals.material, kHashes[internals.algorithm.hash].digest, data,
        signature);
    default:
      throw notSupported(`${algorithm.name} cannot verify`);
  }
}

function cipher(encrypt, algorithm, key, data) {
  algorithm = normalizeAlgorithm(algorithm, 'algorithm');
  const internals = useKey(key, algorithm, encrypt ? 'encrypt' : 'decrypt');
  data = toView(data, 'data');
  const bits = internals.algorithm.length;
  try {
    if (algorithm.name === 'AES-CBC') {
      const iv = toView(algorithm.iv, 'algorithm.iv');
      if (iv.length !== 16)
        throw operationError('algorithm.iv must contain exactly 16 bytes');
      const c = new _Cipher(
        `aes-${bits}-cbc`, internals.material, iv, encrypt, 16);
      return toArrayBuffer(concatBytes(c.update(data), c.final()));
    }
    if (algorithm.name === 'AES-GCM') {
      const iv = toView(algorithm.iv, 'algorithm.iv');
      const tagBits =
        algorithm.tagLength === undefined ? 128 : algorithm.tagLength;
      if (!ArrayPrototypeIncludes(kAesGcmTagLengths, tagBits))
        throw operationError(`${tagBits} is not a valid AES-GCM tag length`);
      const tagLength = tagBits / 8;
      const c = new _Cipher(
        `aes-${bits}-gcm`, internals.material, iv, encrypt, tagLength);
      if (algorithm.additionalData !== undefined)
        c.setAAD(toView(algorithm.additionalData, 'algorithm.additionalData'));
      if (encrypt) {
        const body = concatBytes(c.update(data), c.final());
        return toArrayBuffer(concatBytes(body, c.getAuthTag()));
      }
      // The tag is the end of the ciphertext.
      if (data.length < tagLength)
        throw operationError('The provided data is too small.');
      const split = data.length - tagLength;
      c.setAuthTag(TypedArrayPrototypeSubarray(data, split));
      return toArrayBuffer(concatBytes(
        c.update(TypedArrayPrototypeSubarray(data, 0, split)), c.final()));
    }
  } catch (err) {
    if (err?.name === 'OperationError')
      throw err;
    throw operationFailed(err);
  }
  throw notSupported(
    `${algorithm.name} cannot ${encrypt ? 'encrypt' : 'decrypt'}`);
}

// `length` is in bits; null asks for everything a key agreement produces.
function deriveBits(algorithm, baseKey, length, usage = 'deriveBits') {
  algorithm = normalizeAlgorithm(algorithm, 'algorithm');
  const internals = useKey(baseKey, algorithm, usage);
  if (length !== null && (typeof length !== 'number' || !(length >= 0)))
    throw new ERR_INVALID_ARG_TYPE('length', 'number', length);
  if (algorithm.name === 'HKDF') {
    if (length === null)
      throw operationError('length cannot be null');
    if (length % 8 !== 0)
      throw operationError('length must be a multiple of 8');
    const hash = normalizeHash(algorithm.hash, 'algorithm.hash');
    const salt = toView(algorithm.salt, 'algorithm.salt');
    const info = toView(algorithm.info, 'algorithm.info');
    if (length === 0)
      return toArrayBuffer(new Uint8Array(0));
    let bytes;
    try {
      // More than 255 blocks of the hash is more than HKDF can produce.
      bytes = _hkdf(
        kHashes[hash].digest, internals.material, salt, info, length / 8);
    } catch (err) {
      throw operationFailed(err);
    }
    return toArrayBuffer(toBytes(bytes));
  }
  if (algorithm.name === 'X25519') {
    if (internals.type !== 'private') {
      throw lazyDOMException(
        'baseKey must be a private key', 'InvalidAccessError');
    }
    const peer = kKeys.get(algorithm.public);
    if (peer === undefined) {
      throw new ERR_INVALID_ARG_TYPE(
        'algorithm.public', 'CryptoKey', algorithm.public);
    }
    if (peer.type !== 'public' || peer.algorithm.name !== 'X25519') {
      throw lazyDOMException(
        'algorithm.public must be an X25519 public key', 'InvalidAccessError');
    }
    let secret;
    try {
      secret = _diffieHellman(internals.material, peer.material);
    } catch (err) {
      throw operationFailed(err);
    }
    if (length === null)
      return toArrayBuffer(toBytes(secret));
    // The first `length` bits: whole bytes, then the high bits of one more
    // with the rest of it zeroed.
    const byteLength = MathCeil(length / 8);
    if (byteLength > secret.length)
      throw operationError('derived bit length is too small');
    const bytes = toBytes(TypedArrayPrototypeSubarray(secret, 0, byteLength));
    if (length % 8 !== 0)
      bytes[byteLength - 1] &= 0xff << (8 - length % 8);
    return toArrayBuffer(bytes);
  }
  throw notSupported(`${algorithm.name} cannot derive bits`);
}

function deriveKey(algorithm, baseKey, derivedKeyType, extractable, usages) {
  derivedKeyType = normalizeAlgorithm(derivedKeyType, 'derivedKeyAlgorithm');
  let length;
  switch (derivedKeyType.name) {
    case 'HMAC':
      if (derivedKeyType.length !== undefined) {
        checkHmacLength(
          derivedKeyType.length, 'HmacImportParams', dataError);
      }
      length = derivedKeyType.length === undefined ?
        kHashes[normalizeHash(derivedKeyType.hash, 'derivedKeyAlgorithm.hash')]
          .block :
        derivedKeyType.length;
      break;
    case 'AES-GCM':
    case 'AES-CBC':
      length = derivedKeyType.length;
      if (length !== 128 && length !== 192 && length !== 256)
        throw operationError('Invalid key length');
      break;
    case 'HKDF':
      length = null;
      break;
    default:
      throw notSupported(`${derivedKeyType.name} keys cannot be derived`);
  }
  const bits = deriveBits(algorithm, baseKey, length, 'deriveKey');
  return importSecretKey('raw', bits, derivedKeyType, extractable, usages);
}

// Calls fn(...args) after checking the receiver and the argument count. A
// throw becomes a rejection, as Web IDL requires of a promise-returning
// operation.
function operation(self, required, args, fn) {
  try {
    if (self !== subtle)
      throw new ERR_INVALID_THIS('SubtleCrypto');
    if (args.length < required) {
      throw new ERR_MISSING_ARGS(
        `${required} arguments required, but only ${args.length} present`);
    }
    return PromiseResolve(ReflectApply(fn, undefined, args));
  } catch (err) {
    return PromiseReject(err);
  }
}

class SubtleCrypto {
  constructor() {
    throw new ERR_ILLEGAL_CONSTRUCTOR();
  }

  digest(algorithm, data) {
    return operation(this, 2, arguments, digest);
  }

  generateKey(algorithm, extractable, keyUsages) {
    return operation(this, 3, arguments, generateKey);
  }

  importKey(format, keyData, algorithm, extractable, keyUsages) {
    return operation(this, 5, arguments, importKey);
  }

  exportKey(format, key) {
    return operation(this, 2, arguments, exportKey);
  }

  sign(algorithm, key, data) {
    return operation(this, 3, arguments, sign);
  }

  verify(algorithm, key, signature, data) {
    return operation(this, 4, arguments, verify);
  }

  encrypt(algorithm, key, data) {
    return operation(this, 3, arguments,
                     (a, k, d) => cipher(true, a, k, d));
  }

  decrypt(algorithm, key, data) {
    return operation(this, 3, arguments,
                     (a, k, d) => cipher(false, a, k, d));
  }

  deriveBits(algorithm, baseKey, length = null) {
    return operation(this, 2, arguments,
                     (a, k, l = null) => deriveBits(a, k, l));
  }

  deriveKey(algorithm, baseKey, derivedKeyAlgorithm, extractable, keyUsages) {
    return operation(this, 5, arguments, deriveKey);
  }

  wrapKey(format, key, wrappingKey, wrapAlgorithm) {
    return operation(this, 4, arguments, () => {
      throw notSupported('wrapKey is not supported in hermes-node');
    });
  }

  unwrapKey(format, wrappedKey, unwrappingKey, unwrapAlgorithm,
            unwrappedKeyAlgorithm, extractable, keyUsages) {
    return operation(this, 7, arguments, () => {
      throw notSupported('unwrapKey is not supported in hermes-node');
    });
  }
}

const subtle = { __proto__: SubtleCrypto.prototype };

class Crypto {
  constructor() {
    throw new ERR_ILLEGAL_CONSTRUCTOR();
  }

  get subtle() {
    if (this !== crypto)
      throw new ERR_INVALID_THIS('Crypto');
    return subtle;
  }

  getRandomValues(array) {
    if (this !== crypto)
      throw new ERR_INVALID_THIS('Crypto');
    if (arguments.length < 1)
      throw new ERR_MISSING_ARGS('typedArray');
    if (!kIntegerTypedArrays.has(
      TypedArrayPrototypeGetSymbolToStringTag(array))) {
      throw lazyDOMException(
        'The data argument must be an integer-type TypedArray',
        'TypeMismatchError');
    }
    const length = array.byteLength;
    if (length > 65536) {
      throw lazyDOMException(
        'The requested length exceeds 65,536 bytes', 'QuotaExceededError');
    }
    if (length !== 0) {
      _randomFillSync(
        new Uint8Array(array.buffer, array.byteOffset, length), 0, length);
    }
    return array;
  }

  randomUUID() {
    if (this !== crypto)
      throw new ERR_INVALID_THIS('Crypto');
    return require('crypto').randomUUID();
  }
}

const crypto = { __proto__: Crypto.prototype };

ObjectDefineProperties(Crypto.prototype, {
  [SymbolToStringTag]: {
    __proto__: null,
    enumerable: false,
    configurable: true,
    writable: false,
    value: 'Crypto',
  },
  subtle: kEnumerableProperty,
  getRandomValues: kEnumerableProperty,
  randomUUID: kEnumerableProperty,
});

ObjectDefineProperties(SubtleCrypto.prototype, {
  [SymbolToStringTag]: {
    __proto__: null,
    enumerable: false,
    configurable: true,
    writable: false,
    value: 'SubtleCrypto',
  },
  digest: kEnumerableProperty,
  generateKey: kEnumerableProperty,
  importKey: kEnumerableProperty,
  exportKey: kEnumerableProperty,
  sign: kEnumerableProperty,
  verify: kEnumerableProperty,
  encrypt: kEnumerableProperty,
  decrypt: kEnumerableProperty,
  deriveBits: kEnumerableProperty,
  deriveKey: kEnumerableProperty,
  wrapKey: kEnumerableProperty,
  unwrapKey: kEnumerableProperty,
});

module.exports = {
  Crypto,
  CryptoKey,
  SubtleCrypto,
  crypto,
  subtle,
  getRandomValues(array) {
    return ReflectApply(Crypto.prototype.getRandomValues, crypto, arguments);
  },
};
