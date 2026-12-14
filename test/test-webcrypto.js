// RUN: %hermes-node %s | %FileCheck %s
// Web Crypto: globalThis.crypto, require('crypto').webcrypto and
// crypto.subtle. The expected values are the output of Node 22 for the same
// calls, and the same script passes on Node.

'use strict';
const assert = require('assert');
const nodeCrypto = require('crypto');

const { subtle } = crypto;
const hex = (buffer) => Buffer.from(buffer).toString('hex');

// A 2048-bit RSA key, PKCS#8 and SPKI.
const RSA_PKCS8 =
  'MIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQCiJ9REs0+7wSn+oSWV2e1hiaG1' +
  'zNh9yBZhZR3uDJxaPije1XTQwQXaAqNXDUq/Pcg3ZIN+o9jkN0gvH1wTyQYUiVl7pBW+TBIkqMMx' +
  'Tfty1GRLtMfceWastKVoxb5x0z1IBD9/QQ7XHZIJU2jHZWVQnAvMBsBhAYiP4u9IRPcBfmEnnMpq' +
  '1zfCX8sF0GKUsbrQJcfTn23bXIarDWCu7Hf82EiyY6L6P1rQGn3Zt7zXYEvDvSYsnCoNtA3QOpkN' +
  'JrE9LVESIY2kEmfxFkIZHgfwpBqgUsd0N2C5ZvM6FWU+uY4okgZsjPIRpsQEIPeuuXERjXNqR/YF' +
  'yAd7XCxSGX/3AgMBAAECggEAAc9yBjuo6zldL6jlk4ZgU74b87ylZMTEGIhEIkaPxE4nWf2GFVfi' +
  'VIHCXb7Ek91WYTqaYTfmZv3bAh5Wgn4JtwGljG9+MqavboCtKogVWOiCyiRANaJBVtzuxScCrktO' +
  'cYG398K72K5NgBR8pKU+0VHnVnrI0QxvADQ8uaYoynfLLeDLWNI0h4ky+NqKSeK6+wvtFK5X/Xyf' +
  '1lvCwbMsuGIapwtLbuKRaEq36z7uX6W7rfkeloDYArfOQWQtoYNuut2NF2utucHpN7VWI/1EIPdZ' +
  'Y1Q5vBHJqz5meg+IIJJp2hOcVAD1x6ACQLR7sRarW2cCK5gR1tF8u/nYdywakQKBgQDV3sYNaiTG' +
  'ZaosBfdUrt2jrZPqA94AiIrSA+K4dx1cOtz9rb3Ez0ilVM+ndF9Wo8LwKv4odR7z2J7uudY1VGuv' +
  'Pq4I3khGAR6C2p6ROVdcuFR1OqBtG02lDFQONvfT+d3XOyaYJmqeaCrpZup7dWx7CpygQrTmQ05+' +
  'LOh3GvoUeQKBgQDCGSWd/1ZqsDGnJRs/5iv1ZAf3fZ34Z3sNw2ot8lKEwvnhiLCp+NAefxjYva+J' +
  'kinH7k4hp1wkhDiV+tUpZgS/pQ+u9llnUtbc8LgfcNYjnbo8xvvOhd2UIL7JU5YYhaGaELaDwH5O' +
  'U16BnCORt3uwm6GM2ZUgPlY83oTQgAy77wKBgBLAT3kJn2PNshfeBgtksYYSR++ymxpM3m7/bDdk' +
  'KizV9F5Bh2vkCKiGQRabe2hrP0IzYslFS4txqK2hmYhfeHmK81NPueJ5YqVyaYiuEFzOxIjqtPob' +
  '9LjN1ejRJPVu6OZgB0g7xglRdMG2BkUAzJwVGBps/tNZf15Mra0Trm1xAoGAbR6OE2E1SA1+HKWz' +
  'yByyoeZ2xCCO6tPiTj6KNwKAebrTmIOsLiJ/fmWdplwdj43oh0nmCu1309+xoD/ADuIX0VYOlyJP' +
  '6NKdkOCT4rkg6i0GQpzre5OumlQ+bhjbzTVzQJYcxb02RPqBqwQIyycIFqWoEPNR7yqceOPwbvdO' +
  'MWkCgYB0Dpqo7oUakQewrYMiWzaK8+enHXn04Qlvsmdzp+MHdVg0TISLgxAYGFXn5JhATSF3bIon' +
  'QrHCI44oyinV8/7gy3KNRaiAca8TiLfYB27WSoLKdszwG9WLJht9PafRfc3fvY5BQluvLA1MeL+V' +
  'uQwer0tf+XjRSe2qWaOaSj4zAA==';
const RSA_SPKI =
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAoifURLNPu8Ep/qElldntYYmhtczYfcgW' +
  'YWUd7gycWj4o3tV00MEF2gKjVw1Kvz3IN2SDfqPY5DdILx9cE8kGFIlZe6QVvkwSJKjDMU37ctRk' +
  'S7TH3HlmrLSlaMW+cdM9SAQ/f0EO1x2SCVNox2VlUJwLzAbAYQGIj+LvSET3AX5hJ5zKatc3wl/L' +
  'BdBilLG60CXH059t21yGqw1grux3/NhIsmOi+j9a0Bp92be812BLw70mLJwqDbQN0DqZDSaxPS1R' +
  'EiGNpBJn8RZCGR4H8KQaoFLHdDdguWbzOhVlPrmOKJIGbIzyEabEBCD3rrlxEY1zakf2BcgHe1ws' +
  'Uhl/9wIDAQAB';

async function main() {
  assert.strictEqual(nodeCrypto.webcrypto, crypto);
  assert.strictEqual(nodeCrypto.subtle, subtle);
  assert.strictEqual(crypto.subtle, subtle);
  assert(crypto instanceof Crypto);
  assert(subtle instanceof SubtleCrypto);
  assert.strictEqual(Object.prototype.toString.call(crypto), '[object Crypto]');
  assert.throws(() => new Crypto(), { code: 'ERR_ILLEGAL_CONSTRUCTOR' });
  assert.throws(() => new SubtleCrypto(), { code: 'ERR_ILLEGAL_CONSTRUCTOR' });
  assert.throws(() => new CryptoKey(), { code: 'ERR_ILLEGAL_CONSTRUCTOR' });

  // getRandomValues fills the array it is given and returns it.
  {
    const array = new Uint8Array(64);
    assert.strictEqual(crypto.getRandomValues(array), array);
    assert(array.some((byte) => byte !== 0));
    const words = crypto.getRandomValues(new Uint32Array(8));
    assert(words.some((word) => word > 0xffff));
    // Only the view is filled, not the rest of its buffer.
    const backing = new Uint8Array(48);
    crypto.getRandomValues(backing.subarray(16, 32));
    assert(backing.subarray(0, 16).every((byte) => byte === 0));
    assert(backing.subarray(32).every((byte) => byte === 0));
    assert(backing.subarray(16, 32).some((byte) => byte !== 0));
    assert.strictEqual(crypto.getRandomValues(new Uint8Array(0)).length, 0);
    assert.strictEqual(crypto.getRandomValues(new Uint8Array(65536)).length, 65536);
    assert.throws(
      () => crypto.getRandomValues(new Uint8Array(65537)), { name: 'QuotaExceededError' });
    assert.throws(
      () => crypto.getRandomValues(new Float64Array(2)), { name: 'TypeMismatchError' });
    assert.throws(
      () => crypto.getRandomValues(new DataView(new ArrayBuffer(2))), { name: 'TypeMismatchError' });
    assert.strictEqual(nodeCrypto.getRandomValues(new Uint8Array(4)).length, 4);
    const detached = crypto.getRandomValues;
    assert.throws(() => detached(new Uint8Array(1)), { code: 'ERR_INVALID_THIS' });
  }

  assert.match(
    crypto.randomUUID(),
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notStrictEqual(crypto.randomUUID(), crypto.randomUUID());

  // digest
  {
    const abc = new TextEncoder().encode('abc');
    const sha256 = await subtle.digest('SHA-256', abc);
    assert(sha256 instanceof ArrayBuffer);
    assert.strictEqual(sha256.byteLength, 32);
    assert.strictEqual(
      hex(sha256), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    assert.strictEqual(hex(await subtle.digest('SHA-1', abc)),
                       'a9993e364706816aba3e25717850c26c9cd0d89d');
    assert.strictEqual(
      hex(await subtle.digest({ name: 'sha-384' }, abc)),
      'cb00753f45a35e8bb5a03d699ac65007272c32ab0eded1631a8b605a43ff5bed' +
        '8086072ba1e7cc2358baeca134c825a7');
    assert.strictEqual(
      hex(await subtle.digest('SHA-512', abc.buffer)),
      'ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a' +
        '2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f');
    assert.strictEqual(
      hex(await subtle.digest('SHA-256', new Uint8Array(0))),
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    // A view of part of a buffer, a DataView, and 5 MB.
    const padded = new Uint8Array([0, 97, 98, 99, 0]);
    assert.strictEqual(hex(await subtle.digest('SHA-256', padded.subarray(1, 4))), hex(sha256));
    assert.strictEqual(
      hex(await subtle.digest('SHA-256', new DataView(padded.buffer, 1, 3))), hex(sha256));
    const large = Buffer.alloc(5 * 1024 * 1024, 'x');
    assert.strictEqual(
      hex(await subtle.digest('SHA-256', large)),
      nodeCrypto.createHash('sha256').update(large).digest('hex'));
    // The use in ipa-resign's macos-adi.mjs.
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', abc));
    assert.strictEqual(digest.length, 32);
    assert.strictEqual(digest[0], 0xba);

    await assert.rejects(subtle.digest('MD5', abc), { name: 'NotSupportedError' });
    await assert.rejects(subtle.digest('SHA-256', 'abc'), { code: 'ERR_INVALID_ARG_TYPE' });
    await assert.rejects(subtle.digest('SHA-256'), TypeError);
  }

  // HMAC
  {
    const data = Buffer.from('The quick brown fox jumps over the lazy dog');
    const key = await subtle.importKey(
      'raw', Buffer.from('key'), { name: 'HMAC', hash: 'SHA-256' }, true, ['verify', 'sign']);
    assert(key instanceof CryptoKey);
    assert.strictEqual(key.type, 'secret');
    assert.strictEqual(key.extractable, true);
    assert.deepStrictEqual(key.algorithm, { name: 'HMAC', hash: { name: 'SHA-256' }, length: 24 });
    assert.deepStrictEqual(key.usages, ['verify', 'sign']);
    const signature = await subtle.sign('HMAC', key, data);
    assert.strictEqual(
      hex(signature), 'f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8');
    assert.strictEqual(await subtle.verify('HMAC', key, signature, data), true);
    assert.strictEqual(await subtle.verify('HMAC', key, signature, Buffer.from('other')), false);
    assert.strictEqual(await subtle.verify('HMAC', key, signature.slice(1), data), false);
    assert.strictEqual(hex(await subtle.exportKey('raw', key)), hex(Buffer.from('key')));
    assert.deepStrictEqual(await subtle.exportKey('jwk', key), {
      key_ops: ['verify', 'sign'], ext: true, kty: 'oct', k: 'a2V5', alg: 'HS256',
    });
    const fromJwk = await subtle.importKey(
      'jwk', { kty: 'oct', k: 'a2V5' }, { name: 'HMAC', hash: 'SHA-512' }, false, ['sign']);
    assert.strictEqual(
      hex(await subtle.sign('HMAC', fromJwk, data)),
      nodeCrypto.createHmac('sha512', 'key').update(data).digest('hex'));
    // Node's name for this one is not the Web Crypto one.
    await assert.rejects(subtle.exportKey('raw', fromJwk), { name: 'InvalidAccessException' });
    await assert.rejects(
      subtle.verify('HMAC', fromJwk, signature, data), { name: 'InvalidAccessError' });

    const generated = await subtle.generateKey({ name: 'HMAC', hash: 'SHA-384' }, true, ['sign']);
    assert.strictEqual(generated.algorithm.length, 1024);
    assert.strictEqual((await subtle.exportKey('raw', generated)).byteLength, 128);
    await assert.rejects(
      subtle.importKey('raw', Buffer.from('key'), { name: 'HMAC', hash: 'SHA-256' }, true, []),
      { name: 'SyntaxError' });
    await assert.rejects(
      subtle.importKey('raw', Buffer.from('k'), { name: 'HMAC', hash: 'SHA-256' }, true, ['encrypt']),
      { name: 'SyntaxError' });
  }

  // AES-GCM and AES-CBC, against createCipheriv.
  {
    const raw = Buffer.alloc(32, 1);
    const iv = Buffer.alloc(12, 2);
    const aad = Buffer.from('aad');
    const plaintext = Buffer.from('some plaintext longer than a block');
    const key = await subtle.importKey('raw', raw, 'AES-GCM', true, ['encrypt', 'decrypt']);
    assert.deepStrictEqual(key.algorithm, { name: 'AES-GCM', length: 256 });
    const sealed = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, plaintext);
    const cipher = nodeCrypto.createCipheriv('aes-256-gcm', raw, iv);
    cipher.setAAD(aad);
    const expected = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
    assert.strictEqual(hex(sealed), hex(expected));
    const opened = await subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, sealed);
    assert.strictEqual(Buffer.from(opened).toString(), plaintext.toString());
    await assert.rejects(
      subtle.decrypt({ name: 'AES-GCM', iv }, key, sealed), { name: 'OperationError' });
    const short = await subtle.encrypt({ name: 'AES-GCM', iv, tagLength: 96 }, key, plaintext);
    assert.strictEqual(short.byteLength, plaintext.length + 12);
    assert.strictEqual(
      Buffer.from(await subtle.decrypt({ name: 'AES-GCM', iv, tagLength: 96 }, key, short)).toString(),
      plaintext.toString());
    assert.deepStrictEqual(await subtle.exportKey('jwk', key), {
      key_ops: ['encrypt', 'decrypt'], ext: true, kty: 'oct',
      k: raw.toString('base64url'), alg: 'A256GCM',
    });

    const cbcKey = await subtle.importKey('raw', raw.subarray(0, 16), 'AES-CBC', false, ['encrypt', 'decrypt']);
    const cbcIv = Buffer.alloc(16, 5);
    const cbc = await subtle.encrypt({ name: 'AES-CBC', iv: cbcIv }, cbcKey, plaintext);
    const cbcCipher = nodeCrypto.createCipheriv('aes-128-cbc', raw.subarray(0, 16), cbcIv);
    assert.strictEqual(hex(cbc), hex(Buffer.concat([cbcCipher.update(plaintext), cbcCipher.final()])));
    assert.strictEqual(
      Buffer.from(await subtle.decrypt({ name: 'AES-CBC', iv: cbcIv }, cbcKey, cbc)).toString(),
      plaintext.toString());

    const generated = await subtle.generateKey({ name: 'AES-GCM', length: 128 }, true, ['encrypt']);
    assert.strictEqual((await subtle.exportKey('raw', generated)).byteLength, 16);
    await assert.rejects(
      subtle.importKey('raw', Buffer.alloc(5), 'AES-GCM', true, ['encrypt']), { name: 'DataError' });
  }

  // Ed25519. The key is the one in test-crypto-keys.js.
  {
    const seed = Buffer.alloc(32, 7);
    const pkcs8 = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]);
    const privateKey = await subtle.importKey('pkcs8', pkcs8, 'Ed25519', true, ['sign']);
    assert.strictEqual(privateKey.type, 'private');
    assert.deepStrictEqual(privateKey.algorithm, { name: 'Ed25519' });
    const jwk = await subtle.exportKey('jwk', privateKey);
    assert.deepStrictEqual(jwk, {
      key_ops: ['sign'], ext: true, alg: 'Ed25519', crv: 'Ed25519',
      d: seed.toString('base64url'), x: '6kpsY-KcUgq-9VB7Ey7F-ZVHdq6-vnuSQh7qaRRG0iw', kty: 'OKP',
    });
    const publicKey = await subtle.importKey(
      'jwk', { kty: 'OKP', crv: 'Ed25519', x: jwk.x }, { name: 'Ed25519' }, true, ['verify']);
    assert.strictEqual(publicKey.type, 'public');
    const message = Buffer.from('message');
    const signature = await subtle.sign('Ed25519', privateKey, message);
    assert.strictEqual(
      hex(signature), hex(nodeCrypto.sign(null, message, { key: pkcs8, format: 'der', type: 'pkcs8' })));
    assert.strictEqual(await subtle.verify('Ed25519', publicKey, signature, message), true);
    assert.strictEqual(await subtle.verify({ name: 'Ed25519' }, publicKey, signature, seed), false);

    const raw = await subtle.exportKey('raw', publicKey);
    assert.strictEqual(Buffer.from(raw).toString('base64url'), jwk.x);
    const spki = await subtle.exportKey('spki', publicKey);
    assert.strictEqual(hex(spki), '302a300506032b6570032100' + hex(raw));
    assert.strictEqual(hex(await subtle.exportKey('pkcs8', privateKey)), hex(pkcs8));
    const fromRaw = await subtle.importKey('raw', raw, 'Ed25519', true, ['verify']);
    const fromSpki = await subtle.importKey('spki', spki, 'Ed25519', true, ['verify']);
    const fromJwk = await subtle.importKey('jwk', jwk, 'Ed25519', false, ['sign']);
    assert.strictEqual(await subtle.verify('Ed25519', fromRaw, signature, message), true);
    assert.strictEqual(await subtle.verify('Ed25519', fromSpki, signature, message), true);
    assert.strictEqual(hex(await subtle.sign('Ed25519', fromJwk, message)), hex(signature));
    await assert.rejects(subtle.exportKey('pkcs8', fromJwk), { name: 'InvalidAccessException' });
    await assert.rejects(
      subtle.importKey('spki', spki, 'X25519', true, []), { name: 'DataError' });
    await assert.rejects(
      subtle.importKey('raw', Buffer.alloc(5), 'Ed25519', true, ['verify']), { name: 'DataError' });

    const pair = await subtle.generateKey('Ed25519', false, ['sign', 'verify']);
    assert.deepStrictEqual(pair.privateKey.usages, ['sign']);
    assert.deepStrictEqual(pair.publicKey.usages, ['verify']);
    assert.strictEqual(pair.privateKey.extractable, false);
    assert.strictEqual(pair.publicKey.extractable, true);
    const generatedSignature = await subtle.sign('Ed25519', pair.privateKey, message);
    assert.strictEqual(generatedSignature.byteLength, 64);
    assert.strictEqual(
      await subtle.verify('Ed25519', pair.publicKey, generatedSignature, message), true);
  }

  // X25519 and HKDF
  {
    const alice = await subtle.generateKey('X25519', true, ['deriveBits', 'deriveKey']);
    const bob = await subtle.generateKey({ name: 'X25519' }, true, ['deriveBits']);
    assert.deepStrictEqual(alice.publicKey.usages, []);
    const one = await subtle.deriveBits({ name: 'X25519', public: bob.publicKey }, alice.privateKey, 256);
    const two = await subtle.deriveBits({ name: 'X25519', public: alice.publicKey }, bob.privateKey, 256);
    assert.strictEqual(one.byteLength, 32);
    assert.strictEqual(hex(one), hex(two));
    assert.strictEqual(
      hex(await subtle.deriveBits({ name: 'X25519', public: bob.publicKey }, alice.privateKey, 128)),
      hex(one.slice(0, 16)));
    await assert.rejects(
      subtle.deriveBits({ name: 'X25519', public: alice.privateKey }, bob.privateKey, 256),
      { name: 'InvalidAccessError' });

    const ikm = await subtle.importKey('raw', Buffer.from('k'), 'HKDF', false, ['deriveBits', 'deriveKey']);
    const params = { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: new Uint8Array(0) };
    const bits = await subtle.deriveBits(params, ikm, 128);
    assert.strictEqual(hex(bits), 'e4993d66ff42f5306afa8c1ebaf61c73');
    const derived = await subtle.deriveKey(params, ikm, { name: 'AES-GCM', length: 128 }, true, ['encrypt']);
    assert.deepStrictEqual(derived.algorithm, { name: 'AES-GCM', length: 128 });
    assert.strictEqual(hex(await subtle.exportKey('raw', derived)), hex(bits));
    await assert.rejects(
      subtle.importKey('raw', Buffer.from('k'), 'HKDF', true, ['deriveBits']), { name: 'SyntaxError' });
  }

  // RSASSA-PKCS1-v1_5
  {
    const algorithm = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
    const privateKey = await subtle.importKey(
      'pkcs8', Buffer.from(RSA_PKCS8, 'base64'), algorithm, true, ['sign']);
    const publicKey = await subtle.importKey(
      'spki', Buffer.from(RSA_SPKI, 'base64'), algorithm, true, ['verify']);
    assert.strictEqual(publicKey.algorithm.name, 'RSASSA-PKCS1-v1_5');
    assert.strictEqual(publicKey.algorithm.modulusLength, 2048);
    assert.deepStrictEqual([...publicKey.algorithm.publicExponent], [1, 0, 1]);
    assert.deepStrictEqual(publicKey.algorithm.hash, { name: 'SHA-256' });
    const message = Buffer.from('rsa message');
    const signature = await subtle.sign('RSASSA-PKCS1-v1_5', privateKey, message);
    assert.strictEqual(signature.byteLength, 256);
    assert.strictEqual(hex(await subtle.digest('SHA-256', signature)), 'd644237c20ee8ee4a587469194a02a9d02086b6d60c96fd95c3b3f5e7679a7a0');
    assert.strictEqual(await subtle.verify(algorithm, publicKey, signature, message), true);
    assert.strictEqual(
      await subtle.verify(algorithm, publicKey, signature, Buffer.from('other')), false);
    assert.strictEqual(hex(await subtle.exportKey('spki', publicKey)),
                       hex(Buffer.from(RSA_SPKI, 'base64')));
    await assert.rejects(
      subtle.importKey('spki', Buffer.from(RSA_SPKI, 'base64'), 'Ed25519', true, ['verify']),
      { name: 'DataError' });
  }

  // A promise-returning operation rejects; it never throws.
  await assert.rejects(subtle.importKey('raw', Buffer.alloc(16), 'NOPE', true, ['sign']),
                       { name: 'NotSupportedError' });
  await assert.rejects(subtle.sign('HMAC', {}, Buffer.alloc(1)), TypeError);

  console.log('PASS');
  // CHECK: PASS
}

main().catch((e) => console.log('FAIL', e && e.stack));
