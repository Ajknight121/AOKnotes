import { Note, SafeConfig } from './types';
import { advanceHlcTimestamp } from './hlc';
import {
  aes256GcmDecrypt,
  aes256GcmEncrypt,
  pbkdf2Sha256,
  sha256,
} from './pureCrypto';

/**
 * Unified "Safe" Vault Encryption & Session Manager.
 *
 * Design:
 * - All locked notes are grouped together in the "Safe" (`note.lock.inSafe === true`).
 * - A single 256-bit Safe Master Key encrypts all notes in the Safe using AES-256-GCM.
 * - Uses native Web Crypto SubtleCrypto when available (HTTPS Web, localhost, Node.js),
 *   and seamlessly falls back to a byte-for-byte identical pure-TypeScript PBKDF2-SHA256
 *   & AES-256-GCM engine on React Native / Expo Hermes and non-HTTPS LAN dev contexts.
 * - When the user first locks a note, if no Safe PIN exists yet, they are prompted to create a Safe PIN
 *   (and optionally enable Biometrics).
 * - Unlocking the Safe requires ONLY ONE login (via PIN or Biometrics), which unwraps the
 *   Safe Master Key into memory for the active Safe session so the user can view and edit all
 *   Safe notes seamlessly.
 * - The Settings panel can change or reset the Safe PIN at any time via `changeSafePin` or `resetSafePin`.
 */

const SAFE_VERIFICATION_PLAINTEXT = 'AOK_SAFE_VERIFIED_V1';
const PBKDF2_ITERATIONS = 100_000;
const FALLBACK_KEY_MARKER = '__aokFallbackRawKeyBytes';

interface FallbackCryptoKey extends CryptoKey {
  readonly [FALLBACK_KEY_MARKER]: Uint8Array;
}

export interface BiometricKeyringAdapter {
  isAvailable(): Promise<boolean>;
  saveMasterKeyForBiometrics(rawMasterKeyBase64: string): Promise<string | undefined>;
  unlockMasterKeyWithBiometrics(biometricKeyId?: string): Promise<string | null>;
  clearBiometricKey(biometricKeyId?: string): Promise<void>;
}

function getSubtleOrNull(): SubtleCrypto | null {
  if (typeof globalThis.crypto !== 'undefined' && globalThis.crypto.subtle) {
    return globalThis.crypto.subtle;
  }
  return null;
}

function createFallbackCryptoKey(rawBytes: Uint8Array): CryptoKey {
  const copy = new Uint8Array(rawBytes);
  const handle = {
    type: 'secret',
    extractable: true,
    algorithm: { name: 'AES-GCM', length: 256 },
    usages: ['encrypt', 'decrypt'],
    [FALLBACK_KEY_MARKER]: copy,
  } as unknown as FallbackCryptoKey;
  return handle;
}

function getFallbackRawBytes(key: CryptoKey): Uint8Array | null {
  const candidate = key as unknown as Partial<FallbackCryptoKey>;
  if (candidate && candidate[FALLBACK_KEY_MARKER] instanceof Uint8Array) {
    return candidate[FALLBACK_KEY_MARKER];
  }
  return null;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

let fallbackPrngCounter = 0;
let customSecureRandomProvider: ((length: number) => Uint8Array) | null = null;

/**
 * Registers a platform CSPRNG (e.g. `expo-crypto` `getRandomBytes` on React Native)
 * so random keys, salts, and IVs always use hardware entropy even when
 * `globalThis.crypto.getRandomValues` is unavailable.
 */
export function registerSecureRandomProvider(
  provider: ((length: number) => Uint8Array) | null
): void {
  customSecureRandomProvider = provider;
}

export function generateSecureRandomBytes(length: number): Uint8Array {
  if (customSecureRandomProvider) {
    const provided = customSecureRandomProvider(length);
    if (provided && provided.length === length) {
      return provided;
    }
  }
  const arr = new Uint8Array(length);
  if (
    typeof globalThis.crypto !== 'undefined' &&
    typeof globalThis.crypto.getRandomValues === 'function'
  ) {
    globalThis.crypto.getRandomValues(arr);
    return arr;
  }

  // Emergency fallback SHA-256 entropy pool when no CSPRNG is available
  const out = new Uint8Array(length);
  let filled = 0;
  while (filled < length) {
    fallbackPrngCounter++;
    const seedStr = `${Date.now()}:${fallbackPrngCounter}:${Math.random()}:${Math.random()}`;
    const digest = sha256(new TextEncoder().encode(seedStr));
    const take = Math.min(digest.length, length - filled);
    out.set(digest.subarray(0, take), filled);
    filled += take;
  }
  return out;
}

function randomBytes(length: number): Uint8Array {
  return generateSecureRandomBytes(length);
}

/**
 * Computes a non-secret 16-char hex fingerprint (first 8 bytes of SHA-256) of a 256-bit Safe Master Key.
 * Used to verify paired devices share the exact same Safe key without exposing any key material.
 */
export function computeSafeKeyFingerprint(rawMasterKeyBase64: string): string {
  const keyBytes = base64ToBytes(rawMasterKeyBase64);
  const digest = sha256(keyBytes);
  let hex = '';
  for (let i = 0; i < 8; i++) {
    hex += digest[i].toString(16).padStart(2, '0');
  }
  return hex;
}

/**
 * Derives a 256-bit AES-GCM CryptoKey from an arbitrary secret string + salt via PBKDF2-HMAC-SHA256.
 * Uses native Web Crypto when available and falls back seamlessly to pureCrypto.ts.
 */
export async function derivePbkdf2AesKey(
  secret: string,
  salt: Uint8Array,
  iterations = PBKDF2_ITERATIONS
): Promise<CryptoKey> {
  const subtle = getSubtleOrNull();
  const pinBytes = new TextEncoder().encode(secret);

  if (subtle) {
    const baseKey = await subtle.importKey(
      'raw',
      pinBytes,
      { name: 'PBKDF2' },
      false,
      ['deriveKey']
    );
    return subtle.deriveKey(
      {
        name: 'PBKDF2',
        salt: salt as BufferSource,
        iterations,
        hash: 'SHA-256',
      },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  }

  const derivedRaw = pbkdf2Sha256(pinBytes, salt, iterations, 32);
  return createFallbackCryptoKey(derivedRaw);
}

async function derivePinKeyEncryptionKey(pin: string, salt: Uint8Array): Promise<CryptoKey> {
  return derivePbkdf2AesKey(pin, salt, PBKDF2_ITERATIONS);
}

export async function aesGcmEncryptBytes(
  key: CryptoKey,
  iv: Uint8Array,
  plaintext: Uint8Array
): Promise<Uint8Array> {
  const fallbackRaw = getFallbackRawBytes(key);
  const subtle = getSubtleOrNull();
  if (subtle && !fallbackRaw) {
    const buf = await subtle.encrypt(
      { name: 'AES-GCM', iv: iv as BufferSource },
      key,
      plaintext as BufferSource
    );
    return new Uint8Array(buf);
  }
  if (!fallbackRaw) {
    throw new Error('Unable to extract raw key bytes without SubtleCrypto.');
  }
  return aes256GcmEncrypt(fallbackRaw, iv, plaintext);
}

export async function aesGcmDecryptBytes(
  key: CryptoKey,
  iv: Uint8Array,
  ciphertext: Uint8Array
): Promise<Uint8Array> {
  const fallbackRaw = getFallbackRawBytes(key);
  const subtle = getSubtleOrNull();
  if (subtle && !fallbackRaw) {
    const buf = await subtle.decrypt(
      { name: 'AES-GCM', iv: iv as BufferSource },
      key,
      ciphertext as BufferSource
    );
    return new Uint8Array(buf);
  }
  if (!fallbackRaw) {
    throw new Error('Unable to extract raw key bytes without SubtleCrypto.');
  }
  return aes256GcmDecrypt(fallbackRaw, iv, ciphertext);
}

export async function importRawMasterKey(rawMasterKeyBase64: string): Promise<CryptoKey> {
  const rawBytes = base64ToBytes(rawMasterKeyBase64);
  const subtle = getSubtleOrNull();
  if (subtle) {
    return subtle.importKey(
      'raw',
      rawBytes as BufferSource,
      { name: 'AES-GCM', length: 256 },
      true,
      ['encrypt', 'decrypt']
    );
  }
  return createFallbackCryptoKey(rawBytes);
}

export async function exportRawMasterKey(masterKey: CryptoKey): Promise<string> {
  const fallbackRaw = getFallbackRawBytes(masterKey);
  if (fallbackRaw) {
    return bytesToBase64(fallbackRaw);
  }
  const subtle = getSubtleOrNull();
  if (!subtle) {
    throw new Error('Unable to export SubtleCrypto key without SubtleCrypto.');
  }
  const raw = await subtle.exportKey('raw', masterKey);
  return bytesToBase64(new Uint8Array(raw));
}

export async function encryptStringWithMasterKey(
  plaintext: string,
  masterKey: CryptoKey
): Promise<{ cipherBase64: string; ivBase64: string }> {
  const iv = randomBytes(12);
  const encoded = new TextEncoder().encode(plaintext);
  const cipherBytes = await aesGcmEncryptBytes(masterKey, iv, encoded);
  return {
    cipherBase64: bytesToBase64(cipherBytes),
    ivBase64: bytesToBase64(iv),
  };
}

export async function decryptStringWithMasterKey(
  cipherBase64: string,
  ivBase64: string,
  masterKey: CryptoKey
): Promise<string> {
  const iv = base64ToBytes(ivBase64);
  const cipherBytes = base64ToBytes(cipherBase64);
  const plainBytes = await aesGcmDecryptBytes(masterKey, iv, cipherBytes);
  return new TextDecoder().decode(plainBytes);
}

/**
 * Wraps an EXISTING 256-bit Safe Master Key (received from Device Pairing or an Offline Recovery Key)
 * using THIS device's own independent local PIN (and optionally THIS device's hardware biometrics).
 *
 * Each paired device has its own `SafeConfig`, `pinSalt`, local PIN, and biometrics while sharing
 * the underlying 256-bit Safe Master Key so E2E-encrypted Safe notes decrypt cleanly everywhere.
 */
export async function wrapExistingMasterKeyWithPin(
  rawMasterKeyBase64: string,
  newLocalPin: string,
  options?: {
    enableBiometrics?: boolean;
    biometricAdapter?: BiometricKeyringAdapter;
  }
): Promise<{
  config: SafeConfig;
  sessionMasterKey: CryptoKey;
  rawMasterKeyBase64: string;
  safeKeyFingerprint: string;
}> {
  if (!newLocalPin || newLocalPin.trim().length < 4) {
    throw new Error('Safe PIN must be at least 4 characters.');
  }

  const rawMasterKey = base64ToBytes(rawMasterKeyBase64);
  if (rawMasterKey.length !== 32) {
    throw new Error('Invalid Safe Master Key: expected 32 bytes (256-bit key).');
  }

  const normalizedKeyBase64 = bytesToBase64(rawMasterKey);
  const safeKeyFingerprint = computeSafeKeyFingerprint(normalizedKeyBase64);
  const sessionMasterKey = await importRawMasterKey(normalizedKeyBase64);

  const pinSalt = randomBytes(16);
  const pinKek = await derivePinKeyEncryptionKey(newLocalPin, pinSalt);
  const wrapIv = randomBytes(12);

  const wrappedBytes = await aesGcmEncryptBytes(pinKek, wrapIv, rawMasterKey);

  const verification = await encryptStringWithMasterKey(
    SAFE_VERIFICATION_PLAINTEXT,
    sessionMasterKey
  );

  let biometricsEnabled = false;
  let biometricKeyId: string | undefined;

  if (options?.enableBiometrics && options.biometricAdapter) {
    const available = await options.biometricAdapter.isAvailable();
    if (available) {
      biometricKeyId = await options.biometricAdapter.saveMasterKeyForBiometrics(
        normalizedKeyBase64
      );
      biometricsEnabled = true;
    }
  }

  const config: SafeConfig = {
    isConfigured: true,
    pinSalt: bytesToBase64(pinSalt),
    wrappedMasterKeyIv: bytesToBase64(wrapIv),
    wrappedMasterKey: bytesToBase64(wrappedBytes),
    verificationCipher: verification.cipherBase64,
    verificationIv: verification.ivBase64,
    biometricsEnabled,
    biometricKeyId,
    safeKeyFingerprint,
    updatedAt: Date.now(),
  };

  return {
    config,
    sessionMasterKey,
    rawMasterKeyBase64: normalizedKeyBase64,
    safeKeyFingerprint,
  };
}

/**
 * Sets up the Safe for the first time when a user locks their first page or configures a PIN.
 * Returns both the persisted `SafeConfig` and the unlocked `CryptoKey` for the current session.
 */
export async function setupSafePin(
  newPin: string,
  options?: {
    enableBiometrics?: boolean;
    biometricAdapter?: BiometricKeyringAdapter;
  }
): Promise<{
  config: SafeConfig;
  sessionMasterKey: CryptoKey;
  rawMasterKeyBase64: string;
  safeKeyFingerprint: string;
}> {
  if (!newPin || newPin.trim().length < 4) {
    throw new Error('Safe PIN must be at least 4 characters.');
  }

  const rawMasterKey = randomBytes(32);
  const rawMasterKeyBase64 = bytesToBase64(rawMasterKey);
  return wrapExistingMasterKeyWithPin(rawMasterKeyBase64, newPin, options);
}

/**
 * Unlocks the Safe session using the user's Safe PIN (one login unlocks all notes in the Safe).
 */
export async function unlockSafeSessionWithPin(
  pin: string,
  config: SafeConfig
): Promise<{ sessionMasterKey: CryptoKey; rawMasterKeyBase64: string }> {
  if (!config.isConfigured) {
    throw new Error('Safe PIN has not been configured yet.');
  }

  const pinSalt = base64ToBytes(config.pinSalt);
  const wrapIv = base64ToBytes(config.wrappedMasterKeyIv);
  const wrappedBytes = base64ToBytes(config.wrappedMasterKey);

  try {
    const pinKek = await derivePinKeyEncryptionKey(pin, pinSalt);
    const rawMasterBytes = await aesGcmDecryptBytes(pinKek, wrapIv, wrappedBytes);
    const rawMasterKeyBase64 = bytesToBase64(rawMasterBytes);
    const sessionMasterKey = await importRawMasterKey(rawMasterKeyBase64);

    const check = await decryptStringWithMasterKey(
      config.verificationCipher,
      config.verificationIv,
      sessionMasterKey
    );
    if (check !== SAFE_VERIFICATION_PLAINTEXT) {
      throw new Error('Safe verification failed.');
    }

    return { sessionMasterKey, rawMasterKeyBase64 };
  } catch {
    throw new Error('Incorrect Safe PIN.');
  }
}

/**
 * Unlocks the Safe session using hardware Biometrics (FaceID / TouchID / Android Biometric / WebAuthn).
 */
export async function unlockSafeSessionWithBiometrics(
  config: SafeConfig,
  biometricAdapter: BiometricKeyringAdapter
): Promise<{ sessionMasterKey: CryptoKey; rawMasterKeyBase64: string }> {
  if (!config.isConfigured || !config.biometricsEnabled) {
    throw new Error('Biometric unlock is not enabled for the Safe.');
  }

  const rawMasterKeyBase64 = await biometricAdapter.unlockMasterKeyWithBiometrics(
    config.biometricKeyId
  );
  if (!rawMasterKeyBase64) {
    throw new Error('Biometric authentication was cancelled or failed.');
  }

  const sessionMasterKey = await importRawMasterKey(rawMasterKeyBase64);
  const check = await decryptStringWithMasterKey(
    config.verificationCipher,
    config.verificationIv,
    sessionMasterKey
  );
  if (check !== SAFE_VERIFICATION_PLAINTEXT) {
    throw new Error('Biometric key verification failed.');
  }

  return { sessionMasterKey, rawMasterKeyBase64 };
}

/**
 * Changes or resets the Safe PIN from the Settings panel.
 * - When `existingSessionMasterKey` (or `currentPin`) is provided, re-wraps the SAME Safe Master Key
 *   with the new PIN so all existing Safe notes remain accessible without even needing to re-encrypt every note.
 * - When `forceNewSafeVault` is true (e.g. user forgot their PIN and chooses to reset Safe), creates a new Safe Master Key.
 */
export async function changeOrResetSafePin(
  newPin: string,
  currentConfig: SafeConfig,
  options: {
    currentPin?: string;
    unlockedSessionMasterKey?: CryptoKey;
    forceResetVault?: boolean;
    enableBiometrics?: boolean;
    biometricAdapter?: BiometricKeyringAdapter;
  }
): Promise<{ config: SafeConfig; sessionMasterKey: CryptoKey; rawMasterKeyBase64: string }> {
  if (!newPin || newPin.trim().length < 4) {
    throw new Error('New Safe PIN must be at least 4 characters.');
  }

  let sessionMasterKey: CryptoKey | undefined = options.unlockedSessionMasterKey;
  if (!sessionMasterKey && options.currentPin && currentConfig.isConfigured) {
    const unlocked = await unlockSafeSessionWithPin(options.currentPin, currentConfig);
    sessionMasterKey = unlocked.sessionMasterKey;
  }

  if (!sessionMasterKey) {
    if (options.forceResetVault || !currentConfig.isConfigured) {
      return setupSafePin(newPin, {
        enableBiometrics: options.enableBiometrics ?? currentConfig.biometricsEnabled,
        biometricAdapter: options.biometricAdapter,
      });
    }
    throw new Error('Current PIN or unlocked Safe session is required to change PIN.');
  }

  const rawMasterKeyBase64 = await exportRawMasterKey(sessionMasterKey);
  const rawMasterKeyBytes = base64ToBytes(rawMasterKeyBase64);
  const safeKeyFingerprint = computeSafeKeyFingerprint(rawMasterKeyBase64);

  const newPinSalt = randomBytes(16);
  const newPinKek = await derivePinKeyEncryptionKey(newPin, newPinSalt);
  const newWrapIv = randomBytes(12);

  const wrappedBytes = await aesGcmEncryptBytes(
    newPinKek,
    newWrapIv,
    rawMasterKeyBytes
  );

  const updatedConfig: SafeConfig = {
    ...currentConfig,
    isConfigured: true,
    pinSalt: bytesToBase64(newPinSalt),
    wrappedMasterKeyIv: bytesToBase64(newWrapIv),
    wrappedMasterKey: bytesToBase64(wrappedBytes),
    biometricsEnabled: options.enableBiometrics ?? currentConfig.biometricsEnabled,
    safeKeyFingerprint,
    updatedAt: Date.now(),
  };

  return { config: updatedConfig, sessionMasterKey, rawMasterKeyBase64 };
}

/**
 * Moves a note into the Safe and encrypts its content at rest with the Safe Master Key.
 */
export async function moveNoteToSafe(
  note: Note,
  sessionMasterKey: CryptoKey,
  deviceId?: string,
  now = Date.now()
): Promise<Note> {
  if (note.lock.inSafe && note.lock.isEncryptedAtRest) {
    return note;
  }

  const encryptedBody = await encryptStringWithMasterKey(note.content, sessionMasterKey);
  return {
    ...note,
    content: encryptedBody.cipherBase64,
    preview: '🔒 Protected in Safe',
    updatedAt: now,
    hlcTimestamp: advanceHlcTimestamp(deviceId ?? note.deviceId, note.hlcTimestamp, now),
    lock: {
      inSafe: true,
      isEncryptedAtRest: true,
      iv: encryptedBody.ivBase64,
    },
  };
}

/**
 * Decrypts a Safe note in memory for viewing/editing once the Safe session is unlocked.
 * Does NOT remove the note from the Safe.
 */
export async function decryptSafeNoteForSession(
  note: Note,
  sessionMasterKey: CryptoKey
): Promise<Note> {
  if (!note.lock.isEncryptedAtRest || !note.lock.iv) {
    return note;
  }

  const plainContent = await decryptStringWithMasterKey(
    note.content,
    note.lock.iv,
    sessionMasterKey
  );

  return {
    ...note,
    content: plainContent,
    preview: plainContent.slice(0, 140),
    lock: {
      ...note.lock,
      inSafe: true,
      isEncryptedAtRest: false,
    },
  };
}

/**
 * Re-encrypts an edited Safe note for at-rest storage while keeping it inside the Safe.
 */
export async function encryptSafeNoteForStorage(
  decryptedSafeNote: Note,
  sessionMasterKey: CryptoKey
): Promise<Note> {
  const encryptedBody = await encryptStringWithMasterKey(
    decryptedSafeNote.content,
    sessionMasterKey
  );
  return {
    ...decryptedSafeNote,
    content: encryptedBody.cipherBase64,
    preview: '🔒 Protected in Safe',
    lock: {
      inSafe: true,
      isEncryptedAtRest: true,
      iv: encryptedBody.ivBase64,
    },
  };
}

/**
 * Removes a note from the Safe back to the regular main notes board (decrypted).
 */
export async function removeNoteFromSafe(
  note: Note,
  sessionMasterKey: CryptoKey,
  deviceId?: string,
  now = Date.now()
): Promise<Note> {
  const decrypted = note.lock.isEncryptedAtRest
    ? await decryptSafeNoteForSession(note, sessionMasterKey)
    : note;

  return {
    ...decrypted,
    preview: decrypted.content.slice(0, 140),
    updatedAt: now,
    hlcTimestamp: advanceHlcTimestamp(deviceId ?? note.deviceId, note.hlcTimestamp, now),
    lock: {
      inSafe: false,
      isEncryptedAtRest: false,
      iv: undefined,
    },
  };
}

/**
 * Re-encrypts all Safe notes encrypted under `oldMasterKey` with `newMasterKey`, advancing each
 * migrated note's HLC timestamp so the updated ciphertext propagates cleanly on sync.
 *
 * Used for:
 * 1. Merging a device's pre-existing local Safe into a newly paired Vault's shared Safe Master Key.
 * 2. Rotating the Vault's Safe Master Key if a device is lost or compromised.
 */
export async function reencryptSafeNotesWithNewMasterKey(
  notes: Note[],
  oldMasterKey: CryptoKey,
  newMasterKey: CryptoKey,
  deviceId?: string,
  now = Date.now()
): Promise<{ notes: Note[]; migratedCount: number }> {
  const result: Note[] = [];
  let migratedCount = 0;

  for (const note of notes) {
    if (!note.lock.inSafe || note.status === 'deleted') {
      result.push(note);
      continue;
    }

    try {
      const decrypted = note.lock.isEncryptedAtRest
        ? await decryptSafeNoteForSession(note, oldMasterKey)
        : note;
      const reencrypted = await encryptSafeNoteForStorage(decrypted, newMasterKey);
      result.push({
        ...reencrypted,
        updatedAt: now,
        hlcTimestamp: advanceHlcTimestamp(deviceId ?? note.deviceId, note.hlcTimestamp, now),
      });
      migratedCount++;
    } catch {
      // Leave notes that were already encrypted under another key untouched
      result.push(note);
    }
  }

  return { notes: result, migratedCount };
}
