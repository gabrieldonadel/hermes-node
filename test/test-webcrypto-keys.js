// RUN: %hermes-node %s | %FileCheck %s
// Web Crypto keys: what a CryptoKey keeps to itself, and what importKey,
// generateKey, deriveBits and AES-GCM accept. The expected values and errors
// are those of Node 24, and the same script passes on Node 22 and 24 (the few
// places where Node 22 differs are marked).

'use strict';
const assert = require('assert');

const { subtle } = crypto;
const hex = (buffer) => Buffer.from(buffer).toString('hex');
const node24 = Number(process.versions.node.split('.')[0]) >= 24;

const HS256 = { name: 'HMAC', hash: 'SHA-256' };
const X25519_PKCS8 = '302e020100300506032b656e04220420';
const ED25519_X = '6kpsY-KcUgq-9VB7Ey7F-ZVHdq6-vnuSQh7qaRRG0iw';

// A 1024-bit RSA private key in PKCS#1 (RSAPrivateKey), made for this test.
const RSA_PKCS1 =
  'MIIEowIBAAKCAQEAosvNXXzy7K0C0vyIHlAjj/oo4XMhtJCn+546sIfklxjqYOtxIbPdIpkNAHIo' +
  '6h/R12nC7n5rLRiLKS5QmUUEpE5u1r9yLMAPei+Y88jS6ywdyUW25AVeulJubeCHYb3kpejidPK1' +
  '54OXKDavekqzZyKiV2WvD7+7HLjf/KQCNyWwYU/amSUG1WPfgOF8WKBaZ5EXUEZAxuB8isJINOtR' +
  'ggLkmNYTHGRMJiT7GMmkjiKXjBhd2RbDrL48ObkByyCu6oK//8goqnzN+mqrGh+KeE2I+gDQMIM8' +
  'WAq2+EMQYaHCGWxpo6/Fhj5And4JDFe+YuI36dsyT8F9m8csfbkJ/QIDAQABAoIBACQoqU4tDRX1' +
  'na14StGU0jlOApuEw4VEJhOUwwtnu6W18oUhdmjadvES1pj1QlIyTB0RECuB59NF4s78SwmoE05d' +
  'X3ASaM04wZdNkCcBwZtbmqgUdHl0GeS/n2iHWPqkP298aSQ5rp6kE0Rq1RIQGoX7YtyPqNESMIDC' +
  'LXoDgbx2puXs/d8NEFtaSCUvewWGUhhfoHORUaUKoSLPW7ERJWfR2mNM95wP8hXCrgT04BJtFvbu' +
  '+VXjXkgD1+MsYQkmaT1aUIrQzMA6SBoh4zMoNF9tRF4/nCS+BaWI0bqp3fD5vmGaLqm7sLuPCqS9' +
  '4pSAkONUflz5XEa55EOXe3JRXIECgYEA4qZlvBM1HUA2MyJibz7TvIWIfI+iQG07yvFCjGo0BL1w' +
  'rllWatl2MiqFzXBM7QRYSUz/MREySIDasNBAtFv37rAImULVpTpP9gsOfYQ3rkWEgRLLGsSsG3c7' +
  'lceYLpG4Ks5u5qbYD5VZjpwAmwpUW0M9fyqaOuBszKmKLbzxK8ECgYEAt+CayhkGMkLRVa0kPSf8' +
  'VgL+8ZeJL9GomEjhwvEwjS32noQ9FaiddtG1SeQgFmvzoJz1l6hEpFXE7Y3RHIH10miLXtiR5mgT' +
  'cU0ElzpOrhD49UUUMwBUjK7s2LCAzd8l5eqvSBdrKqH+rRG6RLLlqu6EaV7N/4yyk+J1bhR83T0C' +
  'gYAume4DDKP4HrLGMsSwgOeCNKaKjfHbc1o+8Pow6slFTDo17vKAx7OwvuOCCRwYA7OvZqB100ZW' +
  'd///KOKU8u/4aMNr170b2vCD82QIVL4qG+sRqu6N03BbuVlMA5z7vkRysL1GuXllQt0GIHdTaX1M' +
  'wneLhRPvFSPptNZPbzDbQQKBgQCSABhH4gjGfcGDmt/MY2R70xMlNyJpwrpweGYyCJp5bwaEJRHv' +
  'kZu+DZM54ZYM15hxbk+fJK+kIKolyVZBoXtTn0kSfTmTzg2qB/JeNaDlm3piHYCFYny/2+EZyUPs' +
  's4N/BJI61sVz636xYwMYq0erKooetHUytT/SJp0BU+k1LQKBgGBgyByDF2q68AquoviwwVV9PuH1' +
  'IM41oQLS5EtkN7F8t5loJu/IZiA+XqB8fz/nNyP+NiGBrPP1I22QSH328/JoP50cxhbNat+qsFRS' +
  'xAdHx18uXJfT1E0Y5j9b9l8bIs1f45o4dk+v7/FK5gNQ/7z48OD5cOSQ983qABOwhE4j';

// DER: a tag, the length and the content.
function der(tag, content) {
  const length = content.length < 128 ? [content.length] :
    content.length < 256 ? [0x81, content.length] :
      [0x82, content.length >> 8, content.length & 0xff];
  return Buffer.concat([Buffer.from([tag, ...length]), content]);
}

// Everything reachable from `value` through own data properties.
function reachable(value, seen = new Set()) {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function') ||
      seen.has(value)) {
    return seen;
  }
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if ('value' in desc)
      reachable(desc.value, seen);
  }
  return seen;
}

async function main() {
  // A key's secret is not a property of the key, under any name or symbol.
  {
    const secret = Buffer.from('a secret key value');
    const key = await subtle.importKey('raw', secret, HS256, false, ['sign']);
    for (const value of reachable(key)) {
      if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer)
        assert.notStrictEqual(hex(value), hex(secret));
    }
    await assert.rejects(subtle.exportKey('raw', key), { name: 'InvalidAccessException' });

    // The accessors work on keys only.
    const getters = Object.getOwnPropertyDescriptors(CryptoKey.prototype);
    for (const name of ['type', 'extractable', 'algorithm', 'usages']) {
      assert.throws(() => getters[name].get.call({}), TypeError);
    }
    // A look-alike is not a key.
    const fake = Object.create(CryptoKey.prototype);
    await assert.rejects(subtle.sign('HMAC', fake, Buffer.alloc(1)), TypeError);
    await assert.rejects(subtle.exportKey('raw', fake), TypeError);
  }

  // key.algorithm is the caller's copy: changing it does not change what the
  // key does. (On Node 22 `algorithm.hash` is the object sign() reads.)
  {
    const key = await subtle.importKey('raw', Buffer.from('key'), HS256, true, ['sign']);
    const before = hex(await subtle.sign('HMAC', key, Buffer.from('m')));
    assert.strictEqual(key.algorithm, key.algorithm);
    assert.deepStrictEqual(key.algorithm, { name: 'HMAC', length: 24, hash: { name: 'SHA-256' } });
    if (node24) {
      key.algorithm.hash.name = 'SHA-512';
      key.algorithm.name = 'AES-GCM';
      key.algorithm.length = 512;
      assert.strictEqual(hex(await subtle.sign('HMAC', key, Buffer.from('m'))), before);
      assert.strictEqual((await subtle.exportKey('jwk', key)).alg, 'HS256');

      const aes = await subtle.generateKey(
        { name: 'AES-GCM', length: 128 }, true, ['encrypt']);
      aes.algorithm.length = 256;
      assert.strictEqual((await subtle.exportKey('jwk', aes)).alg, 'A128GCM');
    }
    assert.strictEqual(before.length, 64);
    // Nor does changing the array of usages. (Node hands out the array it
    // checks, so this part is for hermes-node.)
    if (process.versions.hermes !== undefined) {
      key.usages.push('verify');
      assert.deepStrictEqual(key.usages, ['sign']);
      await assert.rejects(
        subtle.verify('HMAC', key, Buffer.alloc(32), Buffer.from('m')),
        { name: 'InvalidAccessError' });
    }
  }

  // The public key of a generated pair cannot sign, by any route: its handle
  // holds the public key only.
  {
    const pair = await subtle.generateKey('Ed25519', false, ['sign', 'verify']);
    assert.strictEqual(pair.publicKey.type, 'public');
    assert.strictEqual(pair.publicKey.extractable, true);
    assert.strictEqual(pair.privateKey.extractable, false);
    await assert.rejects(
      subtle.sign('Ed25519', pair.publicKey, Buffer.alloc(1)), { name: 'InvalidAccessError' });
    await assert.rejects(
      subtle.exportKey('pkcs8', pair.publicKey), { name: 'NotSupportedError' });
    const jwk = await subtle.exportKey('jwk', pair.publicKey);
    assert.strictEqual(jwk.d, undefined);
    await assert.rejects(subtle.exportKey('pkcs8', pair.privateKey),
                         { name: 'InvalidAccessException' });
    const signature = await subtle.sign('Ed25519', pair.privateKey, Buffer.from('m'));
    assert.strictEqual(
      await subtle.verify('Ed25519', pair.publicKey, signature, Buffer.from('m')), true);
    for (const value of reachable(pair.publicKey))
      assert(typeof value !== 'object' || value === null || !('material' in value));
  }

  // extractable: false holds for an imported public key too.
  {
    const key = await subtle.importKey('raw', Buffer.alloc(32, 9), 'X25519', false, []);
    assert.strictEqual(key.type, 'public');
    assert.strictEqual(key.extractable, false);
    await assert.rejects(subtle.exportKey('raw', key), { name: 'InvalidAccessException' });
    await assert.rejects(subtle.exportKey('spki', key), { name: 'InvalidAccessException' });
    await assert.rejects(subtle.exportKey('jwk', key), { name: 'InvalidAccessException' });
    const open = await subtle.importKey('raw', Buffer.alloc(32, 9), 'X25519', true, []);
    assert.strictEqual(open.extractable, true);
    assert.strictEqual(hex(await subtle.exportKey('raw', open)), '09'.repeat(32));
    const ed = await subtle.importKey(
      'jwk', { kty: 'OKP', crv: 'Ed25519', x: ED25519_X }, 'Ed25519', false, ['verify']);
    assert.strictEqual(ed.extractable, false);
  }

  // JWK import: "alg", "use" and "key_ops" must agree with the request.
  {
    const hmacJwk = (extra, usages = ['sign']) =>
      subtle.importKey('jwk', { kty: 'oct', k: 'a2V5', ...extra }, HS256, true, usages);
    const aesJwk = (extra) => subtle.importKey(
      'jwk', { kty: 'oct', k: Buffer.alloc(16).toString('base64url'), ...extra },
      'AES-GCM', true, ['encrypt']);
    const edJwk = (extra, usages = ['verify']) => subtle.importKey(
      'jwk', { kty: 'OKP', crv: 'Ed25519', x: ED25519_X, ...extra }, 'Ed25519', true, usages);
    const xJwk = (extra) => subtle.importKey(
      'jwk', { kty: 'OKP', crv: 'X25519', x: ED25519_X, ...extra }, 'X25519', true, []);
    const dataError = { name: 'DataError' };

    assert.strictEqual((await hmacJwk({ alg: 'HS256', use: 'sig' })).type, 'secret');
    await assert.rejects(hmacJwk({ alg: 'HS512' }), dataError);
    await assert.rejects(hmacJwk({ alg: 'A128GCM' }), dataError);
    await assert.rejects(hmacJwk({ use: 'enc' }), dataError);
    await assert.rejects(hmacJwk({ key_ops: ['sign', 'sign'] }), dataError);
    await assert.rejects(hmacJwk({ key_ops: ['verify'] }), dataError);
    await assert.rejects(hmacJwk({ key_ops: 'sign' }), TypeError);
    await assert.rejects(hmacJwk({ kty: undefined }), dataError);
    await assert.rejects(hmacJwk({ kty: 'OKP' }), dataError);
    await assert.rejects(hmacJwk({ ext: false }), dataError);
    // Operations this does not know are skipped, twice or not.
    assert.strictEqual((await hmacJwk({ key_ops: ['sign', 'bogus', 'bogus'] })).type, 'secret');
    assert.deepStrictEqual(
      (await hmacJwk({ key_ops: ['verify', 'sign'] }, ['sign', 'verify'])).usages,
      ['sign', 'verify']);

    assert.strictEqual((await aesJwk({ alg: 'A128GCM', use: 'enc' })).type, 'secret');
    await assert.rejects(aesJwk({ alg: 'A256GCM' }), dataError);
    await assert.rejects(aesJwk({ alg: 'A128CBC' }), dataError);
    await assert.rejects(aesJwk({ use: 'sig' }), dataError);
    await assert.rejects(aesJwk({ key_ops: ['encrypt', 'encrypt'] }), dataError);

    assert.strictEqual((await edJwk({ alg: 'EdDSA' })).type, 'public');
    assert.strictEqual((await edJwk({ alg: 'Ed25519', use: 'sig' })).type, 'public');
    await assert.rejects(edJwk({ alg: 'ES256' }), dataError);
    await assert.rejects(edJwk({ use: 'enc' }), dataError);
    await assert.rejects(edJwk({ key_ops: ['verify', 'verify'] }), dataError);
    await assert.rejects(edJwk({ crv: 'X25519' }), dataError);
    // "use" is checked when the key gets usages, and an X25519 public key
    // has none.
    assert.strictEqual((await xJwk({ use: 'sig' })).type, 'public');
    assert.strictEqual((await edJwk({ use: 'enc' }, [])).type, 'public');
  }

  // AES-GCM: tags of 32, 64, 96, 104, 112, 120 and 128 bits.
  {
    const key = await subtle.importKey(
      'raw', Buffer.alloc(16, 1), 'AES-GCM', false, ['encrypt', 'decrypt']);
    const iv = Buffer.alloc(12, 2);
    const expected = {
      32: '3b817c0fa97ef3cdbe',
      64: '3b817c0fa97ef3cdbe510337cb',
      96: '3b817c0fa97ef3cdbe510337cbe05016fa',
      128: '3b817c0fa97ef3cdbe510337cbe05016fa1582e394',
    };
    for (const tagLength of [32, 64, 96, 104, 112, 120, 128]) {
      const algorithm = { name: 'AES-GCM', iv, tagLength };
      const sealed = Buffer.from(await subtle.encrypt(algorithm, key, Buffer.from('hello')));
      assert.strictEqual(sealed.length, 5 + tagLength / 8);
      assert.strictEqual(hex(sealed), expected[128].slice(0, sealed.length * 2));
      if (expected[tagLength] !== undefined)
        assert.strictEqual(hex(sealed), expected[tagLength]);
      assert.strictEqual(hex(await subtle.decrypt(algorithm, key, sealed)), hex('hello'));

      // A changed tag, a changed byte, and a tag of another length.
      for (const index of [sealed.length - 1, 5, 0]) {
        const tampered = Buffer.from(sealed);
        tampered[index] ^= 1;
        await assert.rejects(subtle.decrypt(algorithm, key, tampered), { name: 'OperationError' });
      }
      await assert.rejects(
        subtle.decrypt(algorithm, key, sealed.subarray(0, sealed.length - 1)),
        { name: 'OperationError' });
      await assert.rejects(
        subtle.decrypt(algorithm, key, sealed.subarray(0, tagLength / 8 - 1)),
        { name: 'OperationError' });
    }
    for (const tagLength of [0, 8, 40, 136, 33]) {
      await assert.rejects(
        subtle.encrypt({ name: 'AES-GCM', iv, tagLength }, key, Buffer.from('hello')),
        { name: 'OperationError' });
    }
  }

  // HMAC: `length` is the length of the key in bits, a whole number of bytes.
  {
    const importHmac = (bytes, length) => subtle.importKey(
      'raw', Buffer.from(bytes), { ...HS256, length }, true, ['sign']);
    await assert.rejects(importHmac([0xff], 7), { name: 'NotSupportedError' });
    await assert.rejects(importHmac([0xff, 0xff], 9), { name: 'NotSupportedError' });
    await assert.rejects(importHmac([0xff], 16), { name: 'DataError' });
    await assert.rejects(importHmac([0xff, 0xff], 8), { name: 'DataError' });
    await assert.rejects(importHmac([0xff], 0), { name: 'DataError' });
    await assert.rejects(importHmac([], undefined), { name: 'DataError' });
    assert.strictEqual((await importHmac([0xff], 8)).algorithm.length, 8);
    assert.strictEqual((await importHmac([0xff, 0xff], 16)).algorithm.length, 16);
    await assert.rejects(
      subtle.importKey('jwk', { kty: 'oct', k: '_w' }, { ...HS256, length: 7 }, true, ['sign']),
      { name: 'NotSupportedError' });

    const generate = (length) => subtle.generateKey({ ...HS256, length }, true, ['sign']);
    await assert.rejects(generate(7), { name: 'NotSupportedError' });
    // Node 22: DataError.
    await assert.rejects(generate(0), { name: node24 ? 'OperationError' : 'DataError' });
    assert.strictEqual((await generate(24)).algorithm.length, 24);
    assert.strictEqual((await generate(undefined)).algorithm.length, 512);
  }

  // X25519 deriveBits: the first `length` bits, with the rest of the last
  // byte zero.
  {
    const mine = await subtle.importKey(
      'pkcs8', Buffer.concat([Buffer.from(X25519_PKCS8, 'hex'), Buffer.alloc(32, 3)]),
      'X25519', true, ['deriveBits']);
    const theirs = await subtle.importKey(
      'pkcs8', Buffer.concat([Buffer.from(X25519_PKCS8, 'hex'), Buffer.alloc(32, 4)]),
      'X25519', true, ['deriveBits']);
    const peer = await subtle.importKey(
      'jwk', { kty: 'OKP', crv: 'X25519', x: (await subtle.exportKey('jwk', theirs)).x },
      'X25519', true, []);
    const derive = async (length) =>
      hex(await subtle.deriveBits({ name: 'X25519', public: peer }, mine, length));
    const all = '40e47a3f525bdcac491d418978d7db5af623ac7afe7623c6d78a5d4fce9d0f63';
    assert.strictEqual(await derive(null), all);
    assert.strictEqual(await derive(256), all);
    assert.strictEqual(await derive(8), '40');
    assert.strictEqual(await derive(13), '40e0');
    assert.strictEqual(await derive(1), '00');
    assert.strictEqual(await derive(2), '40');
    assert.strictEqual(await derive(255), all.slice(0, 62) + '62');
    assert.strictEqual(await derive(0), '');
    await assert.rejects(derive(257), { name: 'OperationError' });
  }

  // HKDF deriveBits: whole bytes, and at most 255 blocks of the hash.
  {
    const key = await subtle.importKey('raw', Buffer.from('k'), 'HKDF', false, ['deriveBits']);
    const algorithm = {
      name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: new Uint8Array(0),
    };
    assert.strictEqual((await subtle.deriveBits(algorithm, key, 65280)).byteLength, 8160);
    assert.strictEqual((await subtle.deriveBits(algorithm, key, 0)).byteLength, 0);
    await assert.rejects(subtle.deriveBits(algorithm, key, 65288), { name: 'OperationError' });
    await assert.rejects(subtle.deriveBits(algorithm, key, 13), { name: 'OperationError' });
    await assert.rejects(subtle.deriveBits(algorithm, key, null), { name: 'OperationError' });
    await assert.rejects(
      subtle.deriveBits({ ...algorithm, hash: 'SHA-1' }, key, 255 * 160 + 8),
      { name: 'OperationError' });
  }

  // pkcs8 means PKCS#8: an RSA key in its own PKCS#1 structure, which is what
  // a PKCS#8 RSA key wraps, is not one.
  {
    const algorithm = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
    const pkcs1 = Buffer.from(RSA_PKCS1, 'base64');
    // PrivateKeyInfo { version 0, rsaEncryption, OCTET STRING { pkcs1 } }
    const pkcs8 = der(0x30, Buffer.concat([
      Buffer.from('020100300d06092a864886f70d0101010500', 'hex'),
      der(0x04, pkcs1),
    ]));
    assert.strictEqual(
      (await subtle.importKey('pkcs8', pkcs8, algorithm, true, ['sign'])).type, 'private');
    await assert.rejects(
      subtle.importKey('pkcs8', pkcs1, algorithm, true, ['sign']), { name: 'DataError' });
    await assert.rejects(
      subtle.importKey('pkcs8', Buffer.from('nope'), 'Ed25519', true, ['sign']),
      { name: 'DataError' });
    // require('crypto') still reads PKCS#1.
    const pem = '-----BEGIN RSA PRIVATE KEY-----\n' +
      RSA_PKCS1.match(/.{1,64}/g).join('\n') + '\n-----END RSA PRIVATE KEY-----\n';
    assert.strictEqual(require('crypto').createPrivateKey(pem).asymmetricKeyType, 'rsa');
  }

  // An algorithm is read member by member: inherited members count, and
  // nothing else on the object is touched.
  {
    const abc = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
    assert.strictEqual(
      hex(await subtle.digest(Object.create({ name: 'SHA-256' }), Buffer.from('abc'))), abc);
    let ran = false;
    const algorithm = {
      name: 'sha-256',
      get other() {
        ran = true;
        return 1;
      },
    };
    assert.strictEqual(hex(await subtle.digest(algorithm, Buffer.from('abc'))), abc);
    assert.strictEqual(ran, false);

    class Params {
      get name() { return 'HMAC'; }
      get hash() { return { name: 'SHA-256' }; }
    }
    const key = await subtle.importKey('raw', Buffer.from('key'), new Params(), true, ['sign']);
    assert.deepStrictEqual(key.algorithm, { name: 'HMAC', length: 24, hash: { name: 'SHA-256' } });
    assert.strictEqual(
      hex(await subtle.sign(new Params(), key, Buffer.from('m'))),
      hex(await subtle.sign('HMAC', key, Buffer.from('m'))));
  }

  // getRandomValues: integer typed arrays, told by what they are and not by
  // the name of their constructor.
  {
    for (const Type of [Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array,
                        Int32Array, Uint32Array, BigInt64Array, BigUint64Array]) {
      const array = new Type(4);
      assert.strictEqual(crypto.getRandomValues(array), array);
    }
    const mismatch = { name: 'TypeMismatchError' };
    assert.throws(() => crypto.getRandomValues(new Float32Array(2)), mismatch);
    assert.throws(() => crypto.getRandomValues(new Float64Array(2)), mismatch);
    assert.throws(() => crypto.getRandomValues(new DataView(new ArrayBuffer(8))), mismatch);
    // Float16Array is not in Node 22.
    if (typeof globalThis.Float16Array === 'function') {
      const Float16 = globalThis.Float16Array;
      assert.throws(() => crypto.getRandomValues(new Float16(2)), mismatch);
      class Uint8Array extends Float16 {}
      assert.throws(() => crypto.getRandomValues(new Uint8Array(2)), mismatch);
    }
    {
      class Float16Array extends Uint8Array {}
      const array = crypto.getRandomValues(new Float16Array(32));
      assert.strictEqual(array.length, 32);
      assert(array.some((byte) => byte !== 0));
    }
    assert.throws(() => crypto.getRandomValues({ constructor: Uint8Array, byteLength: 4 }),
                  mismatch);
  }

  console.log('PASS');
  // CHECK: PASS
}

main().catch((e) => console.log('FAIL', e && e.stack));
