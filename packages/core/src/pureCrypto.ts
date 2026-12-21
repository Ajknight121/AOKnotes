/**
 * Zero-dependency, NIST-compliant pure TypeScript implementations of:
 * - SHA-256 & HMAC-SHA256 (FIPS 180-4 / RFC 2104)
 * - PBKDF2-HMAC-SHA256 (RFC 2898)
 * - AES-256-GCM (FIPS 197 / NIST SP 800-38D)
 *
 * Used automatically as a seamless fallback whenever `globalThis.crypto.subtle` is unavailable
 * (such as React Native / Expo Hermes on Android & iOS, or non-HTTPS LAN dev browsers).
 * Produces 100% byte-for-byte identical outputs to the W3C Web Crypto SubtleCrypto API so
 * encrypted Safe notes remain fully interoperable across Phone, Web, and PC.
 */

// ==================== SHA-256 ====================

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const SHA256_INIT = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

function sha256CompressBlock(
  state: Uint32Array,
  block: Uint8Array,
  offset: number,
  w: Uint32Array
): void {
  for (let i = 0; i < 16; i++) {
    const j = offset + (i << 2);
    w[i] =
      ((block[j] << 24) |
        (block[j + 1] << 16) |
        (block[j + 2] << 8) |
        block[j + 3]) >>>
      0;
  }
  for (let i = 16; i < 64; i++) {
    const w15 = w[i - 15];
    const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
    const w2 = w[i - 2];
    const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
    w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
  }

  let a = state[0];
  let b = state[1];
  let c = state[2];
  let d = state[3];
  let e = state[4];
  let f = state[5];
  let g = state[6];
  let h = state[7];

  for (let i = 0; i < 64; i++) {
    const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
    const ch = (e & f) ^ (~e & g);
    const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
    const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
    const maj = (a & b) ^ (a & c) ^ (b & c);
    const temp2 = (S0 + maj) >>> 0;

    h = g;
    g = f;
    f = e;
    e = (d + temp1) >>> 0;
    d = c;
    c = b;
    b = a;
    a = (temp1 + temp2) >>> 0;
  }

  state[0] = (state[0] + a) >>> 0;
  state[1] = (state[1] + b) >>> 0;
  state[2] = (state[2] + c) >>> 0;
  state[3] = (state[3] + d) >>> 0;
  state[4] = (state[4] + e) >>> 0;
  state[5] = (state[5] + f) >>> 0;
  state[6] = (state[6] + g) >>> 0;
  state[7] = (state[7] + h) >>> 0;
}

export function sha256(data: Uint8Array): Uint8Array {
  const state = new Uint32Array(SHA256_INIT);
  const w = new Uint32Array(64);
  const len = data.length;

  let offset = 0;
  while (len - offset >= 64) {
    sha256CompressBlock(state, data, offset, w);
    offset += 64;
  }

  const remaining = len - offset;
  const padBlock = new Uint8Array(remaining < 56 ? 64 : 128);
  padBlock.set(data.subarray(offset), 0);
  padBlock[remaining] = 0x80;

  const bitLenHi = Math.floor(len / 0x20000000);
  const bitLenLo = (len << 3) >>> 0;
  const tail = padBlock.length - 8;
  padBlock[tail] = (bitLenHi >>> 24) & 0xff;
  padBlock[tail + 1] = (bitLenHi >>> 16) & 0xff;
  padBlock[tail + 2] = (bitLenHi >>> 8) & 0xff;
  padBlock[tail + 3] = bitLenHi & 0xff;
  padBlock[tail + 4] = (bitLenLo >>> 24) & 0xff;
  padBlock[tail + 5] = (bitLenLo >>> 16) & 0xff;
  padBlock[tail + 6] = (bitLenLo >>> 8) & 0xff;
  padBlock[tail + 7] = bitLenLo & 0xff;

  sha256CompressBlock(state, padBlock, 0, w);
  if (padBlock.length === 128) {
    sha256CompressBlock(state, padBlock, 64, w);
  }

  const out = new Uint8Array(32);
  for (let i = 0; i < 8; i++) {
    const v = state[i];
    out[i * 4] = (v >>> 24) & 0xff;
    out[i * 4 + 1] = (v >>> 16) & 0xff;
    out[i * 4 + 2] = (v >>> 8) & 0xff;
    out[i * 4 + 3] = v & 0xff;
  }
  return out;
}

function writeStateToBytes(state: Uint32Array, out: Uint8Array): void {
  for (let i = 0; i < 8; i++) {
    const v = state[i];
    out[i * 4] = (v >>> 24) & 0xff;
    out[i * 4 + 1] = (v >>> 16) & 0xff;
    out[i * 4 + 2] = (v >>> 8) & 0xff;
    out[i * 4 + 3] = v & 0xff;
  }
}

/**
 * Fast, allocation-free PBKDF2-HMAC-SHA256 (RFC 2898).
 * Precomputes the SHA-256 inner/outer key pad states once so each iteration performs only
 * two single-block SHA-256 compressions.
 */
export function pbkdf2Sha256(
  password: Uint8Array,
  salt: Uint8Array,
  iterations: number,
  dkLen = 32
): Uint8Array {
  const keyBlock = new Uint8Array(64);
  if (password.length > 64) {
    keyBlock.set(sha256(password), 0);
  } else {
    keyBlock.set(password, 0);
  }

  const ipad = new Uint8Array(64);
  const opad = new Uint8Array(64);
  for (let i = 0; i < 64; i++) {
    ipad[i] = keyBlock[i] ^ 0x36;
    opad[i] = keyBlock[i] ^ 0x5c;
  }

  const w = new Uint32Array(64);
  const ipadState = new Uint32Array(SHA256_INIT);
  sha256CompressBlock(ipadState, ipad, 0, w);

  const opadState = new Uint32Array(SHA256_INIT);
  sha256CompressBlock(opadState, opad, 0, w);

  // Pre-formatted 64-byte block for hashing a 32-byte digest after a 64-byte pad (total 96 bytes = 768 bits)
  const block32 = new Uint8Array(64);
  block32[32] = 0x80;
  block32[62] = 0x03; // 768 = 0x0300
  block32[63] = 0x00;

  const workState = new Uint32Array(8);
  const dk = new Uint8Array(dkLen);
  const blockCount = Math.ceil(dkLen / 32);

  for (let blockIndex = 1; blockIndex <= blockCount; blockIndex++) {
    // Compute U_1 = HMAC(password, salt || INT_32_BE(blockIndex))
    const saltWithIndex = new Uint8Array(64 + salt.length + 4);
    saltWithIndex.set(ipad, 0);
    saltWithIndex.set(salt, 64);
    saltWithIndex[64 + salt.length] = (blockIndex >>> 24) & 0xff;
    saltWithIndex[64 + salt.length + 1] = (blockIndex >>> 16) & 0xff;
    saltWithIndex[64 + salt.length + 2] = (blockIndex >>> 8) & 0xff;
    saltWithIndex[64 + salt.length + 3] = blockIndex & 0xff;

    const inner1 = sha256(saltWithIndex);
    block32.set(inner1, 0);
    workState.set(opadState);
    sha256CompressBlock(workState, block32, 0, w);

    const u = new Uint8Array(32);
    writeStateToBytes(workState, u);
    const t = new Uint8Array(u);

    for (let iter = 1; iter < iterations; iter++) {
      // Inner: SHA256(ipad || u)
      block32.set(u, 0);
      workState.set(ipadState);
      sha256CompressBlock(workState, block32, 0, w);
      writeStateToBytes(workState, block32);

      // Outer: SHA256(opad || inner)
      workState.set(opadState);
      sha256CompressBlock(workState, block32, 0, w);
      writeStateToBytes(workState, u);

      for (let j = 0; j < 32; j++) {
        t[j] ^= u[j];
      }
    }

    const offset = (blockIndex - 1) * 32;
    const copyLen = Math.min(32, dkLen - offset);
    dk.set(t.subarray(0, copyLen), offset);
  }

  return dk;
}

// ==================== AES-256 (FIPS 197) ====================

const AES_SBOX = new Uint8Array([
  0x63, 0x7c, 0x77, 0x7b, 0xf2, 0x6b, 0x6f, 0xc5, 0x30, 0x01, 0x67, 0x2b, 0xfe, 0xd7, 0xab, 0x76,
  0xca, 0x82, 0xc9, 0x7d, 0xfa, 0x59, 0x47, 0xf0, 0xad, 0xd4, 0xa2, 0xaf, 0x9c, 0xa4, 0x72, 0xc0,
  0xb7, 0xfd, 0x93, 0x26, 0x36, 0x3f, 0xf7, 0xcc, 0x34, 0xa5, 0xe5, 0xf1, 0x71, 0xd8, 0x31, 0x15,
  0x04, 0xc7, 0x23, 0xc3, 0x18, 0x96, 0x05, 0x9a, 0x07, 0x12, 0x80, 0xe2, 0xeb, 0x27, 0xb2, 0x75,
  0x09, 0x83, 0x2c, 0x1a, 0x1b, 0x6e, 0x5a, 0xa0, 0x52, 0x3b, 0xd6, 0xb3, 0x29, 0xe3, 0x2f, 0x84,
  0x53, 0xd1, 0x00, 0xed, 0x20, 0xfc, 0xb1, 0x5b, 0x6a, 0xcb, 0xbe, 0x39, 0x4a, 0x4c, 0x58, 0xcf,
  0xd0, 0xef, 0xaa, 0xfb, 0x43, 0x4d, 0x33, 0x85, 0x45, 0xf9, 0x02, 0x7f, 0x50, 0x3c, 0x9f, 0xa8,
  0x51, 0xa3, 0x40, 0x8f, 0x92, 0x9d, 0x38, 0xf5, 0xbc, 0xb6, 0xda, 0x21, 0x10, 0xff, 0xf3, 0xd2,
  0xcd, 0x0c, 0x13, 0xec, 0x5f, 0x97, 0x44, 0x17, 0xc4, 0xa7, 0x7e, 0x3d, 0x64, 0x5d, 0x19, 0x73,
  0x60, 0x81, 0x4f, 0xdc, 0x22, 0x2a, 0x90, 0x88, 0x46, 0xee, 0xb8, 0x14, 0xde, 0x5e, 0x0b, 0xdb,
  0xe0, 0x32, 0x3a, 0x0a, 0x49, 0x06, 0x24, 0x5c, 0xc2, 0xd3, 0xac, 0x62, 0x91, 0x95, 0xe4, 0x79,
  0xe7, 0xc8, 0x37, 0x6d, 0x8d, 0xd5, 0x4e, 0xa9, 0x6c, 0x56, 0xf4, 0xea, 0x65, 0x7a, 0xae, 0x08,
  0xba, 0x78, 0x25, 0x2e, 0x1c, 0xa6, 0xb4, 0xc6, 0xe8, 0xdd, 0x74, 0x1f, 0x4b, 0xbd, 0x8b, 0x8a,
  0x70, 0x3e, 0xb5, 0x66, 0x48, 0x03, 0xf6, 0x0e, 0x61, 0x35, 0x57, 0xb9, 0x86, 0xc1, 0x1d, 0x9e,
  0xe1, 0xf8, 0x98, 0x11, 0x69, 0xd9, 0x8e, 0x94, 0x9b, 0x1e, 0x87, 0xe9, 0xce, 0x55, 0x28, 0xdf,
  0x8c, 0xa1, 0x89, 0x0d, 0xbf, 0xe6, 0x42, 0x68, 0x41, 0x99, 0x2d, 0x0f, 0xb0, 0x54, 0xbb, 0x16,
]);

const AES_RCON = new Uint8Array([0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80]);

function xtime(a: number): number {
  return ((a << 1) ^ (a & 0x80 ? 0x1b : 0x00)) & 0xff;
}

function expandAes256Key(key: Uint8Array): Uint8Array {
  if (key.length !== 32) {
    throw new Error('AES-256 requires a 32-byte key.');
  }
  const rk = new Uint8Array(240); // 15 round keys * 16 bytes
  rk.set(key, 0);

  let bytesGenerated = 32;
  let rconIdx = 0;

  while (bytesGenerated < 240) {
    let t0 = rk[bytesGenerated - 4];
    let t1 = rk[bytesGenerated - 3];
    let t2 = rk[bytesGenerated - 2];
    let t3 = rk[bytesGenerated - 1];

    if (bytesGenerated % 32 === 0) {
      const tmp = t0;
      t0 = AES_SBOX[t1] ^ AES_RCON[rconIdx++];
      t1 = AES_SBOX[t2];
      t2 = AES_SBOX[t3];
      t3 = AES_SBOX[tmp];
    } else if (bytesGenerated % 32 === 16) {
      t0 = AES_SBOX[t0];
      t1 = AES_SBOX[t1];
      t2 = AES_SBOX[t2];
      t3 = AES_SBOX[t3];
    }

    rk[bytesGenerated] = rk[bytesGenerated - 32] ^ t0;
    rk[bytesGenerated + 1] = rk[bytesGenerated - 31] ^ t1;
    rk[bytesGenerated + 2] = rk[bytesGenerated - 30] ^ t2;
    rk[bytesGenerated + 3] = rk[bytesGenerated - 29] ^ t3;
    bytesGenerated += 4;
  }

  return rk;
}

function aes256EncryptBlock(
  input: Uint8Array,
  out: Uint8Array,
  rk: Uint8Array
): void {
  // Initial AddRoundKey
  let s0 = input[0] ^ rk[0];
  let s1 = input[1] ^ rk[1];
  let s2 = input[2] ^ rk[2];
  let s3 = input[3] ^ rk[3];
  let s4 = input[4] ^ rk[4];
  let s5 = input[5] ^ rk[5];
  let s6 = input[6] ^ rk[6];
  let s7 = input[7] ^ rk[7];
  let s8 = input[8] ^ rk[8];
  let s9 = input[9] ^ rk[9];
  let s10 = input[10] ^ rk[10];
  let s11 = input[11] ^ rk[11];
  let s12 = input[12] ^ rk[12];
  let s13 = input[13] ^ rk[13];
  let s14 = input[14] ^ rk[14];
  let s15 = input[15] ^ rk[15];

  for (let round = 1; round <= 13; round++) {
    // SubBytes + ShiftRows
    const b0 = AES_SBOX[s0];
    const b1 = AES_SBOX[s5];
    const b2 = AES_SBOX[s10];
    const b3 = AES_SBOX[s15];

    const b4 = AES_SBOX[s4];
    const b5 = AES_SBOX[s9];
    const b6 = AES_SBOX[s14];
    const b7 = AES_SBOX[s3];

    const b8 = AES_SBOX[s8];
    const b9 = AES_SBOX[s13];
    const b10 = AES_SBOX[s2];
    const b11 = AES_SBOX[s7];

    const b12 = AES_SBOX[s12];
    const b13 = AES_SBOX[s1];
    const b14 = AES_SBOX[s6];
    const b15 = AES_SBOX[s11];

    const r = round * 16;

    // MixColumns + AddRoundKey
    const t0 = b0 ^ b1 ^ b2 ^ b3;
    s0 = b0 ^ t0 ^ xtime(b0 ^ b1) ^ rk[r];
    s1 = b1 ^ t0 ^ xtime(b1 ^ b2) ^ rk[r + 1];
    s2 = b2 ^ t0 ^ xtime(b2 ^ b3) ^ rk[r + 2];
    s3 = b3 ^ t0 ^ xtime(b3 ^ b0) ^ rk[r + 3];

    const t1 = b4 ^ b5 ^ b6 ^ b7;
    s4 = b4 ^ t1 ^ xtime(b4 ^ b5) ^ rk[r + 4];
    s5 = b5 ^ t1 ^ xtime(b5 ^ b6) ^ rk[r + 5];
    s6 = b6 ^ t1 ^ xtime(b6 ^ b7) ^ rk[r + 6];
    s7 = b7 ^ t1 ^ xtime(b7 ^ b4) ^ rk[r + 7];

    const t2 = b8 ^ b9 ^ b10 ^ b11;
    s8 = b8 ^ t2 ^ xtime(b8 ^ b9) ^ rk[r + 8];
    s9 = b9 ^ t2 ^ xtime(b9 ^ b10) ^ rk[r + 9];
    s10 = b10 ^ t2 ^ xtime(b10 ^ b11) ^ rk[r + 10];
    s11 = b11 ^ t2 ^ xtime(b11 ^ b8) ^ rk[r + 11];

    const t3 = b12 ^ b13 ^ b14 ^ b15;
    s12 = b12 ^ t3 ^ xtime(b12 ^ b13) ^ rk[r + 12];
    s13 = b13 ^ t3 ^ xtime(b13 ^ b14) ^ rk[r + 13];
    s14 = b14 ^ t3 ^ xtime(b14 ^ b15) ^ rk[r + 14];
    s15 = b15 ^ t3 ^ xtime(b15 ^ b12) ^ rk[r + 15];
  }

  // Final round (SubBytes + ShiftRows + AddRoundKey, no MixColumns)
  const r14 = 224;
  out[0] = AES_SBOX[s0] ^ rk[r14];
  out[1] = AES_SBOX[s5] ^ rk[r14 + 1];
  out[2] = AES_SBOX[s10] ^ rk[r14 + 2];
  out[3] = AES_SBOX[s15] ^ rk[r14 + 3];

  out[4] = AES_SBOX[s4] ^ rk[r14 + 4];
  out[5] = AES_SBOX[s9] ^ rk[r14 + 5];
  out[6] = AES_SBOX[s14] ^ rk[r14 + 6];
  out[7] = AES_SBOX[s3] ^ rk[r14 + 7];

  out[8] = AES_SBOX[s8] ^ rk[r14 + 8];
  out[9] = AES_SBOX[s13] ^ rk[r14 + 9];
  out[10] = AES_SBOX[s2] ^ rk[r14 + 10];
  out[11] = AES_SBOX[s7] ^ rk[r14 + 11];

  out[12] = AES_SBOX[s12] ^ rk[r14 + 12];
  out[13] = AES_SBOX[s1] ^ rk[r14 + 13];
  out[14] = AES_SBOX[s6] ^ rk[r14 + 14];
  out[15] = AES_SBOX[s11] ^ rk[r14 + 15];
}

// ==================== AES-256-GCM (NIST SP 800-38D) ====================

function readU32BE(buf: Uint8Array, offset: number): number {
  return (
    ((buf[offset] << 24) |
      (buf[offset + 1] << 16) |
      (buf[offset + 2] << 8) |
      buf[offset + 3]) >>>
    0
  );
}

function writeU32BE(buf: Uint8Array, offset: number, val: number): void {
  buf[offset] = (val >>> 24) & 0xff;
  buf[offset + 1] = (val >>> 16) & 0xff;
  buf[offset + 2] = (val >>> 8) & 0xff;
  buf[offset + 3] = val & 0xff;
}

/**
 * Multiplication in GF(2^128) modulo x^128 + x^7 + x^2 + x + 1 (NIST SP 800-38D Algorithm 1).
 * Mutates `x` in place to hold `x * y`.
 */
function gf128MulInPlace(x: Uint8Array, y: Uint8Array): void {
  let z0 = 0;
  let z1 = 0;
  let z2 = 0;
  let z3 = 0;

  let v0 = readU32BE(y, 0);
  let v1 = readU32BE(y, 4);
  let v2 = readU32BE(y, 8);
  let v3 = readU32BE(y, 12);

  for (let byteIdx = 0; byteIdx < 16; byteIdx++) {
    const xb = x[byteIdx];
    for (let bit = 7; bit >= 0; bit--) {
      if ((xb >>> bit) & 1) {
        z0 = (z0 ^ v0) >>> 0;
        z1 = (z1 ^ v1) >>> 0;
        z2 = (z2 ^ v2) >>> 0;
        z3 = (z3 ^ v3) >>> 0;
      }
      const lsb = v3 & 1;
      v3 = ((v3 >>> 1) | ((v2 & 1) << 31)) >>> 0;
      v2 = ((v2 >>> 1) | ((v1 & 1) << 31)) >>> 0;
      v1 = ((v1 >>> 1) | ((v0 & 1) << 31)) >>> 0;
      v0 = (v0 >>> 1) >>> 0;
      if (lsb) {
        v0 = (v0 ^ 0xe1000000) >>> 0;
      }
    }
  }

  writeU32BE(x, 0, z0);
  writeU32BE(x, 4, z1);
  writeU32BE(x, 8, z2);
  writeU32BE(x, 12, z3);
}

function computeGhash(h: Uint8Array, ciphertext: Uint8Array): Uint8Array {
  const y = new Uint8Array(16);
  const len = ciphertext.length;

  for (let offset = 0; offset < len; offset += 16) {
    const blockLen = Math.min(16, len - offset);
    for (let i = 0; i < blockLen; i++) {
      y[i] ^= ciphertext[offset + i];
    }
    gf128MulInPlace(y, h);
  }

  // Final length block: 64-bit bitlen(AAD=0) || 64-bit bitlen(ciphertext)
  const bitLenHi = Math.floor(len / 0x20000000);
  const bitLenLo = (len << 3) >>> 0;
  y[8] ^= (bitLenHi >>> 24) & 0xff;
  y[9] ^= (bitLenHi >>> 16) & 0xff;
  y[10] ^= (bitLenHi >>> 8) & 0xff;
  y[11] ^= bitLenHi & 0xff;
  y[12] ^= (bitLenLo >>> 24) & 0xff;
  y[13] ^= (bitLenLo >>> 16) & 0xff;
  y[14] ^= (bitLenLo >>> 8) & 0xff;
  y[15] ^= bitLenLo & 0xff;
  gf128MulInPlace(y, h);

  return y;
}

function buildInitialCounterBlock(iv: Uint8Array, h: Uint8Array): Uint8Array {
  const j0 = new Uint8Array(16);
  if (iv.length === 12) {
    j0.set(iv, 0);
    j0[15] = 1;
    return j0;
  }
  // General IV length via GHASH(H, iv || pad || len(iv))
  return computeGhash(h, iv);
}

function incrementCounter32(cb: Uint8Array): void {
  const next = (readU32BE(cb, 12) + 1) >>> 0;
  writeU32BE(cb, 12, next);
}

function gctr(
  rk: Uint8Array,
  icb: Uint8Array,
  input: Uint8Array
): Uint8Array {
  const out = new Uint8Array(input.length);
  const cb = new Uint8Array(icb);
  const keystream = new Uint8Array(16);

  for (let offset = 0; offset < input.length; offset += 16) {
    aes256EncryptBlock(cb, keystream, rk);
    const blockLen = Math.min(16, input.length - offset);
    for (let i = 0; i < blockLen; i++) {
      out[offset + i] = input[offset + i] ^ keystream[i];
    }
    incrementCounter32(cb);
  }
  return out;
}

/**
 * Encrypts `plaintext` with AES-256-GCM and returns `ciphertext || 16-byte authTag`
 * (matching W3C Web Crypto SubtleCrypto output format).
 */
export function aes256GcmEncrypt(
  key32: Uint8Array,
  iv: Uint8Array,
  plaintext: Uint8Array
): Uint8Array {
  const rk = expandAes256Key(key32);
  const zeroBlock = new Uint8Array(16);
  const h = new Uint8Array(16);
  aes256EncryptBlock(zeroBlock, h, rk);

  const j0 = buildInitialCounterBlock(iv, h);
  const icb = new Uint8Array(j0);
  incrementCounter32(icb);

  const ciphertext = gctr(rk, icb, plaintext);
  const s = computeGhash(h, ciphertext);
  const tagMask = new Uint8Array(16);
  aes256EncryptBlock(j0, tagMask, rk);

  const result = new Uint8Array(ciphertext.length + 16);
  result.set(ciphertext, 0);
  for (let i = 0; i < 16; i++) {
    result[ciphertext.length + i] = s[i] ^ tagMask[i];
  }
  return result;
}

/**
 * Decrypts `ciphertextWithTag` (`ciphertext || 16-byte authTag`) using AES-256-GCM.
 * Verifies the 16-byte authentication tag in constant time before returning plaintext.
 */
export function aes256GcmDecrypt(
  key32: Uint8Array,
  iv: Uint8Array,
  ciphertextWithTag: Uint8Array
): Uint8Array {
  if (ciphertextWithTag.length < 16) {
    throw new Error('Invalid AES-GCM ciphertext: too short.');
  }

  const rk = expandAes256Key(key32);
  const zeroBlock = new Uint8Array(16);
  const h = new Uint8Array(16);
  aes256EncryptBlock(zeroBlock, h, rk);

  const cipherLen = ciphertextWithTag.length - 16;
  const ciphertext = ciphertextWithTag.subarray(0, cipherLen);
  const providedTag = ciphertextWithTag.subarray(cipherLen);

  const j0 = buildInitialCounterBlock(iv, h);
  const s = computeGhash(h, ciphertext);
  const tagMask = new Uint8Array(16);
  aes256EncryptBlock(j0, tagMask, rk);

  let diff = 0;
  for (let i = 0; i < 16; i++) {
    diff |= (s[i] ^ tagMask[i]) ^ providedTag[i];
  }
  if (diff !== 0) {
    throw new Error('AES-GCM authentication failed.');
  }

  const icb = new Uint8Array(j0);
  incrementCounter32(icb);
  return gctr(rk, icb, ciphertext);
}
