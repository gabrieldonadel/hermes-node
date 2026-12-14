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

const {
  ArrayBufferPrototypeSlice,
  ArrayFrom,
  ArrayIsArray,
  ArrayPrototypeIncludes,
  ArrayPrototypeSlice,
  ObjectDefineProperties,
  ObjectDefineProperty,
  ObjectFreeze,
  PromiseReject,
  PromiseResolve,
  ReflectApply,
  SafeSet,
  StringPrototypeToUpperCase,
  SymbolIterator,
  SymbolToStringTag,
  TypedArrayPrototypeGetBuffer,
  TypedArrayPrototypeGetByteLength,
  TypedArrayPrototypeGetByteOffset,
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
  isDataView,
  isFloat32Array,
  isFloat64Array,
} = require('internal/util/types');
const { Buffer } = require('buffer');

const kKey = Symbol('kKey');

// Web Crypto hash name -> OpenSSL digest name and HMAC block size in bits.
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

// DER prefixes of the two curve25519 key types: an SPKI or PKCS#8 structure
// is the prefix followed by the 32 raw key bytes.
const kOkp = {
  '__proto__': null,
  'Ed25519': {
    type: 'ed25519',
    spki: '302a300506032b6570032100',
    pkcs8: '302e020100300506032b657004220420',
    publicUsages: ['verify'],
    privateUsages: ['sign'],
  },
  'X25519': {
    type: 'x25519',
    spki: '302a300506032b656e032100',
    pkcs8: '302e020100300506032b656e04220420',
    publicUsages: [],
    privateUsages: ['deriveBits', 'deriveKey'],
  },
};

const kAllUsages = [
  'encrypt', 'decrypt', 'sign', 'verify', 'deriveKey', 'deriveBits',
  'wrapKey', 'unwrapKey',
];

function notSupported(message) {
  return lazyDOMException(message, 'NotSupportedError');
}

function dataError(message) {
  return lazyDOMException(message, 'DataError');
}

function operationError(message) {
  return lazyDOMException(message, 'OperationError');
}

// { name, ...params } with the canonical name, from a string or a dictionary.
function normalizeAlgorithm(algorithm, argument) {
  let result;
  if (typeof algorithm === 'string') {
    result = { name: algorithm };
  } else if (algorithm !== null && typeof algorithm === 'object') {
    result = { ...algorithm };
    if (result.name === undefined) {
      throw new ERR_INVALID_ARG_TYPE(
        `${argument}.name`, 'string', result.name);
    }
  } else {
    throw new ERR_INVALID_ARG_TYPE(
      argument, ['string', 'Object'], algorithm);
  }
  const name = kAlgorithmNames[StringPrototypeToUpperCase(`${result.name}`)];
  if (name === undefined)
    throw notSupported('Unrecognized algorithm name');
  result.name = name;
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

function fromBase64Url(string, member) {
  if (typeof string !== 'string')
    throw dataError(`Invalid JWK "${member}" member`);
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
    }, { ...options, depth: options.depth == null ? null : options.depth - 1 })}`;
  }

  get type() {
    return getKey(this).type;
  }

  get extractable() {
    return getKey(this).extractable;
  }

  get algorithm() {
    return getKey(this).algorithm;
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
  const internals = key?.[kKey];
  if (internals === undefined)
    throw new ERR_INVALID_THIS('CryptoKey');
  return internals;
}

// `material` is the secret bytes of a 'secret' key and the binding's key
// handle of a 'public' or 'private' key.
function createKey(type, material, algorithm, extractable, usages) {
  const key = { __proto__: CryptoKey.prototype };
  ObjectDefineProperty(key, kKey, {
    __proto__: null,
    value: {
      type,
      material,
      algorithm: ObjectFreeze(algorithm),
      extractable: type === 'public' ? true : !!extractable,
      usages,
    },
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
  const internals = key?.[kKey];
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
  h.init(kHashes[internals.algorithm.hash.name].digest, internals.material);
  h.update(data);
  return h.digest();
}

// --- Secret keys ------------------------------------------------------------

const kSecretUsages = {
  '__proto__': null,
  'HMAC': ['sign', 'verify'],
  'AES-GCM': ['encrypt', 'decrypt', 'wrapKey', 'unwrapKey'],
  'AES-CBC': ['encrypt', 'decrypt', 'wrapKey', 'unwrapKey'],
  'HKDF': ['deriveKey', 'deriveBits'],
};

function checkAesLength(bits) {
  if (bits !== 128 && bits !== 192 && bits !== 256)
    throw dataError('Invalid key length');
}

// The algorithm of a secret key holding `bytes`.
function secretKeyAlgorithm(algorithm, bytes) {
  const bits = bytes.length * 8;
  switch (algorithm.name) {
    case 'HMAC': {
      if (bits === 0)
        throw dataError('Zero-length key is not supported');
      let length = bits;
      if (algorithm.length !== undefined) {
        // A length shorter than the key data masks the last byte's low bits
        // away; like Node, only a length that fits the data is accepted.
        if (algorithm.length > bits || algorithm.length <= bits - 8)
          throw dataError('Invalid key length');
        length = algorithm.length;
      }
      return {
        name: 'HMAC',
        hash: { name: normalizeHash(algorithm.hash, 'algorithm.hash') },
        length,
      };
    }
    case 'AES-GCM':
    case 'AES-CBC':
      checkAesLength(bits);
      return { name: algorithm.name, length: bits };
    default:
      return { name: 'HKDF' };
  }
}

function importSecretKey(format, keyData, algorithm, extractable, usages) {
  usages = checkUsages(usages, kSecretUsages[algorithm.name], 'secret');
  let bytes;
  if (format === 'raw') {
    bytes = toBytes(keyData, 'keyData');
  } else if (format === 'jwk' && algorithm.name !== 'HKDF') {
    if (keyData === null || typeof keyData !== 'object')
      throw new ERR_INVALID_ARG_TYPE('keyData', 'JsonWebKey', keyData);
    if (keyData.kty !== 'oct')
      throw dataError('Invalid JWK "kty" Parameter');
    checkJwk(keyData, extractable, usages);
    bytes = fromBase64Url(keyData.k, 'k');
  } else {
    throw notSupported(
      `Unable to import ${algorithm.name} key with format ${format}`);
  }
  if (algorithm.name === 'HKDF' && extractable) {
    throw lazyDOMException(
      'KDF keys are not extractable', 'SyntaxError');
  }
  return createKey(
    'secret', bytes, secretKeyAlgorithm(algorithm, bytes), extractable,
    usages);
}

// The "ext" and "key_ops" members of a JWK being imported.
function checkJwk(jwk, extractable, usages) {
  if (jwk.ext === false && extractable)
    throw dataError('JWK "ext" Parameter and extractable mismatch');
  if (jwk.key_ops !== undefined) {
    if (!ArrayIsArray(jwk.key_ops))
      throw dataError('Invalid JWK "key_ops" Parameter');
    for (let i = 0; i < usages.length; i++) {
      if (!ArrayPrototypeIncludes(jwk.key_ops, usages[i]))
        throw dataError('Key operations and usage mismatch');
    }
  }
}

function generateSecretKey(algorithm, extractable, usages) {
  let bits;
  if (algorithm.name === 'HMAC') {
    const hash = normalizeHash(algorithm.hash, 'algorithm.hash');
    bits = algorithm.length === undefined ?
      kHashes[hash].block : algorithm.length;
    if (typeof bits !== 'number' || bits <= 0 || bits % 8 !== 0)
      throw operationError('Invalid key length');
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

function parseKey(der, isPrivate) {
  try {
    return _keyParse(der, 'der', isPrivate);
  } catch {
    throw dataError('Invalid keyData');
  }
}

function importOkpKey(format, keyData, algorithm, extractable, usages) {
  const okp = kOkp[algorithm.name];
  let isPrivate = false;
  let handle;
  switch (format) {
    case 'raw': {
      const raw = toView(keyData, 'keyData');
      if (raw.length !== 32)
        throw dataError('Invalid keyData');
      handle = parseKey(concatBytes(fromHex(okp.spki), raw), false);
      break;
    }
    case 'spki':
      handle = parseKey(toView(keyData, 'keyData'), false);
      break;
    case 'pkcs8':
      isPrivate = true;
      handle = parseKey(toView(keyData, 'keyData'), true);
      break;
    case 'jwk': {
      if (keyData === null || typeof keyData !== 'object')
        throw new ERR_INVALID_ARG_TYPE('keyData', 'JsonWebKey', keyData);
      if (keyData.kty !== 'OKP')
        throw dataError('Invalid JWK "kty" Parameter');
      if (keyData.crv !== algorithm.name)
        throw dataError('JWK "crv" Parameter and algorithm name mismatch');
      isPrivate = keyData.d !== undefined;
      const publicBytes = fromBase64Url(keyData.x, 'x');
      if (publicBytes.length !== 32)
        throw dataError('Invalid JWK "x" member');
      if (isPrivate) {
        const privateBytes = fromBase64Url(keyData.d, 'd');
        if (privateBytes.length !== 32)
          throw dataError('Invalid JWK "d" member');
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
        `Unable to import ${algorithm.name} key with format ${format}`);
  }
  if (_keyType(handle) !== okp.type)
    throw dataError('Invalid key type');
  const type = isPrivate ? 'private' : 'public';
  usages = checkUsages(
    usages, isPrivate ? okp.privateUsages : okp.publicUsages, type);
  if (format === 'jwk')
    checkJwk(keyData, extractable, usages);
  return createKey(
    type, handle, { name: algorithm.name }, extractable, usages);
}

function generateOkpKeyPair(algorithm, extractable, usages) {
  const okp = kOkp[algorithm.name];
  // A curve25519 private key is 32 random bytes.
  const handle = parseKey(
    concatBytes(fromHex(okp.pkcs8), randomBytes(32)), true);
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
  return {
    publicKey: createKey(
      'public', handle, { name: algorithm.name }, true, publicUsages),
    privateKey: createKey(
      'private', handle, { name: algorithm.name }, extractable,
      privateUsages),
  };
}

function importRsaKey(format, keyData, algorithm, extractable, usages) {
  if (format !== 'spki' && format !== 'pkcs8') {
    throw notSupported(
      `Unable to import ${algorithm.name} key with format ${format}`);
  }
  const isPrivate = format === 'pkcs8';
  const hash = normalizeHash(algorithm.hash, 'algorithm.hash');
  const handle = parseKey(toView(keyData, 'keyData'), isPrivate);
  if (_keyType(handle) !== 'rsa')
    throw dataError('Invalid key type');
  const type = isPrivate ? 'private' : 'public';
  usages = checkUsages(usages, isPrivate ? ['sign'] : ['verify'], type);
  const params = _keyRsaParams(handle);
  return createKey(type, handle, {
    name: algorithm.name,
    modulusLength: params.modulusLength,
    publicExponent: toBytes(params.publicExponent),
    hash: { name: hash },
  }, extractable, usages);
}

function exportKey(format, key) {
  const internals = key?.[kKey];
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
    const jwk = {
      key_ops: ArrayPrototypeSlice(internals.usages),
      ext: true,
      kty: 'oct',
      k: toBase64Url(material),
    };
    jwk.alg = algorithm.name === 'HMAC' ?
      kHashes[algorithm.hash.name].jwk :
      `A${algorithm.length}${algorithm.name.slice(4)}`;
    return jwk;
  }

  const okp = kOkp[algorithm.name];
  switch (format) {
    case 'spki':
      if (type !== 'public')
        throw lazyDOMException(
          'spki exports a public key', 'InvalidAccessError');
      return toArrayBuffer(_keyExport(material, false, 'der'));
    case 'pkcs8':
      if (type !== 'private')
        throw lazyDOMException(
          'pkcs8 exports a private key', 'InvalidAccessError');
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
        internals.material, kHashes[internals.algorithm.hash.name].digest,
        data));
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
        internals.material, kHashes[internals.algorithm.hash.name].digest,
        data, signature);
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
      if (tagBits !== 96 && tagBits !== 104 && tagBits !== 112 &&
          tagBits !== 120 && tagBits !== 128) {
        throw operationError(`${tagBits} is not a valid AES-GCM tag length`);
      }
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
    throw lazyDOMException(
      'The operation failed for an operation-specific reason',
      { name: 'OperationError', cause: err });
  }
  throw notSupported(
    `${algorithm.name} cannot ${encrypt ? 'encrypt' : 'decrypt'}`);
}

// `length` is in bits; null asks for everything a key agreement produces.
function deriveBits(algorithm, baseKey, length, usage = 'deriveBits') {
  algorithm = normalizeAlgorithm(algorithm, 'algorithm');
  const internals = useKey(baseKey, algorithm, usage);
  if (algorithm.name === 'HKDF') {
    if (length === null || length === undefined || length % 8 !== 0)
      throw operationError('length must be a multiple of 8');
    const hash = normalizeHash(algorithm.hash, 'algorithm.hash');
    const bytes = _hkdf(
      kHashes[hash].digest, internals.material,
      toView(algorithm.salt, 'algorithm.salt'),
      toView(algorithm.info, 'algorithm.info'), length / 8);
    return toArrayBuffer(toBytes(bytes));
  }
  if (algorithm.name === 'X25519') {
    if (internals.type !== 'private')
      throw lazyDOMException('baseKey must be a private key', 'InvalidAccessError');
    const peer = algorithm.public?.[kKey];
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
      throw lazyDOMException(
        'The operation failed for an operation-specific reason',
        { name: 'OperationError', cause: err });
    }
    if (length === null || length === undefined)
      return toArrayBuffer(toBytes(secret));
    if (length % 8 !== 0 || length > secret.length * 8)
      throw operationError('Invalid length');
    return toArrayBuffer(toBytes(
      TypedArrayPrototypeSubarray(secret, 0, length / 8)));
  }
  throw notSupported(`${algorithm.name} cannot derive bits`);
}

function deriveKey(algorithm, baseKey, derivedKeyType, extractable, usages) {
  derivedKeyType = normalizeAlgorithm(derivedKeyType, 'derivedKeyAlgorithm');
  let length;
  switch (derivedKeyType.name) {
    case 'HMAC':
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
    if (!isArrayBufferView(array) || isDataView(array) ||
        isFloat32Array(array) || isFloat64Array(array) ||
        array.constructor?.name === 'Float16Array') {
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
