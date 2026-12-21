import {
  DevicePlatform,
  DeviceProfile,
  EncryptedPairingOffer,
  PairingEnvelopePayload,
  PairingQrData,
  VaultIdentity,
} from './types';
import {
  aesGcmDecryptBytes,
  aesGcmEncryptBytes,
  base64ToBytes,
  bytesToBase64,
  computeSafeKeyFingerprint,
  derivePbkdf2AesKey,
  generateSecureRandomBytes,
  importRawMasterKey,
} from './cryptoLock';
import { sha256 } from './pureCrypto';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const RECOVERY_KEY_VERSION = 0x01;
const PAIRING_PBKDF2_ITERATIONS = 100_000;
const DEFAULT_PAIRING_TTL_MS = 5 * 60 * 1000; // 5 minutes
const CLOUD_SUBKEY_DOMAIN_PREFIX = 'AOK_CLOUD_E2EE_V1:';

export function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export function bytesToBase32(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let output = '';

  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }

  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }

  return output;
}

export function base32ToBytes(encoded: string): Uint8Array {
  const cleaned = encoded.toUpperCase().replace(/[\s-=]+/g, '');
  if (!cleaned) {
    return new Uint8Array(0);
  }

  let bits = 0;
  let value = 0;
  const out: number[] = [];

  for (let i = 0; i < cleaned.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(cleaned[i]);
    if (idx === -1) {
      throw new Error(`Invalid Base32 character "${cleaned[i]}" in key.`);
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }

  return new Uint8Array(out);
}

function groupBy4(str: string): string {
  const chunks: string[] = [];
  for (let i = 0; i < str.length; i += 4) {
    chunks.push(str.slice(i, i + 4));
  }
  return chunks.join('-');
}

/**
 * Formats a 16-char hex Safe key fingerprint as readable 4-char groups (e.g. "A4F9-C201-7B8E-3D10").
 */
export function formatKeyFingerprint(hexFingerprint?: string): string {
  if (!hexFingerprint) return 'Not configured';
  return groupBy4(hexFingerprint.toUpperCase());
}

/**
 * Creates a persistent unique device profile for this installation.
 */
export function createLocalDeviceProfile(
  platform: DevicePlatform,
  customName?: string,
  now = Date.now()
): DeviceProfile {
  const randomId = bytesToHex(generateSecureRandomBytes(6));
  const defaultNames: Record<DevicePlatform, string> = {
    web: 'Web Browser',
    ios: 'iPhone / iPad',
    android: 'Android Phone',
    'pc-daemon': 'Personal PC',
  };
  return {
    deviceId: `${platform}-${randomId}`,
    deviceName: customName?.trim() || defaultNames[platform],
    platform,
    createdAt: now,
  };
}

/**
 * Creates a new local-first cryptographic Vault Identity (no central server account required).
 */
export function createVaultIdentity(
  initialDevice: DeviceProfile,
  vaultName = 'My AOKnotes Vault',
  now = Date.now()
): VaultIdentity {
  const vaultHex = bytesToHex(generateSecureRandomBytes(8));
  return {
    vaultId: `v1-${vaultHex}`,
    vaultName,
    createdAt: now,
    pairedDevices: [initialDevice],
  };
}

/**
 * Encodes a Vault ID + 256-bit Safe Master Key into a checksum-verified offline Recovery Key
 * (`AOK1-XXXX-XXXX-...`). Allows restoring the vault on a new device without an existing device online.
 */
export function encodeVaultRecoveryKey(
  vaultId: string,
  rawMasterKeyBase64: string
): string {
  const vaultIdBytes = new TextEncoder().encode(vaultId.trim());
  if (vaultIdBytes.length === 0 || vaultIdBytes.length > 48) {
    throw new Error('Vault ID must be between 1 and 48 UTF-8 bytes.');
  }

  const keyBytes = base64ToBytes(rawMasterKeyBase64);
  if (keyBytes.length !== 32) {
    throw new Error('Safe Master Key must be 32 bytes (256-bit).');
  }

  const payloadLen = 2 + vaultIdBytes.length + 32;
  const payload = new Uint8Array(payloadLen);
  payload[0] = RECOVERY_KEY_VERSION;
  payload[1] = vaultIdBytes.length;
  payload.set(vaultIdBytes, 2);
  payload.set(keyBytes, 2 + vaultIdBytes.length);

  const checksum = sha256(payload);
  const full = new Uint8Array(payloadLen + 2);
  full.set(payload, 0);
  full[payloadLen] = checksum[0];
  full[payloadLen + 1] = checksum[1];

  return `AOK1-${groupBy4(bytesToBase32(full))}`;
}

/**
 * Decodes and validates an offline Vault Recovery Key (`AOK1-...`).
 * Verifies the 2-byte SHA-256 checksum to immediately catch typos.
 */
export function decodeVaultRecoveryKey(recoveryKey: string): {
  vaultId: string;
  rawMasterKeyBase64: string;
  safeKeyFingerprint: string;
} {
  const trimmed = recoveryKey.trim().toUpperCase();
  const body = trimmed.startsWith('AOK1-')
    ? trimmed.slice(5)
    : trimmed.startsWith('AOK1')
      ? trimmed.slice(4)
      : trimmed;

  const bytes = base32ToBytes(body);
  if (bytes.length < 37) {
    throw new Error('Recovery Key is incomplete or too short.');
  }

  const version = bytes[0];
  if (version !== RECOVERY_KEY_VERSION) {
    throw new Error(`Unsupported Recovery Key version (${version}).`);
  }

  const vaultIdLen = bytes[1];
  const expectedLen = 2 + vaultIdLen + 32 + 2;
  if (vaultIdLen === 0 || bytes.length !== expectedLen) {
    throw new Error('Recovery Key length is invalid — please check for missing or extra characters.');
  }

  const payload = bytes.subarray(0, expectedLen - 2);
  const checksum = sha256(payload);
  if (
    checksum[0] !== bytes[expectedLen - 2] ||
    checksum[1] !== bytes[expectedLen - 1]
  ) {
    throw new Error('Recovery Key checksum failed — please check for typos.');
  }

  const vaultId = new TextDecoder().decode(bytes.subarray(2, 2 + vaultIdLen));
  const rawKeyBytes = bytes.subarray(2 + vaultIdLen, 2 + vaultIdLen + 32);
  const rawMasterKeyBase64 = bytesToBase64(rawKeyBytes);
  const safeKeyFingerprint = computeSafeKeyFingerprint(rawMasterKeyBase64);

  return {
    vaultId,
    rawMasterKeyBase64,
    safeKeyFingerprint,
  };
}

/**
 * Derives a dedicated 256-bit Cloud E2EE subkey from the Vault's Safe Master Key using
 * domain-separated SHA-256 so one Recovery Key restores both Safe and encrypted Cloud backups.
 */
export function deriveCloudSyncSubkey(rawMasterKeyBase64: string): string {
  const keyBytes = base64ToBytes(rawMasterKeyBase64);
  if (keyBytes.length !== 32) {
    throw new Error('Vault Master Key must be 32 bytes to derive Cloud E2EE subkey.');
  }
  const prefixBytes = new TextEncoder().encode(CLOUD_SUBKEY_DOMAIN_PREFIX);
  const combined = new Uint8Array(prefixBytes.length + keyBytes.length);
  combined.set(prefixBytes, 0);
  combined.set(keyBytes, prefixBytes.length);
  return bytesToBase64(sha256(combined));
}

export interface EncryptedCloudVaultEnvelope {
  schema: 'aok-cloud-e2ee-v1';
  ivBase64: string;
  ciphertextBase64: string;
}

export async function encryptCloudVaultPayload<T>(
  payload: T,
  cloudSubkeyBase64: string
): Promise<EncryptedCloudVaultEnvelope> {
  const key = await importRawMasterKey(cloudSubkeyBase64);
  const iv = generateSecureRandomBytes(12);
  const plaintext = new TextEncoder().encode(JSON.stringify(payload));
  const cipherBytes = await aesGcmEncryptBytes(key, iv, plaintext);
  return {
    schema: 'aok-cloud-e2ee-v1',
    ivBase64: bytesToBase64(iv),
    ciphertextBase64: bytesToBase64(cipherBytes),
  };
}

export async function decryptCloudVaultPayload<T>(
  envelope: EncryptedCloudVaultEnvelope,
  cloudSubkeyBase64: string
): Promise<T> {
  if (envelope.schema !== 'aok-cloud-e2ee-v1') {
    throw new Error('Unsupported encrypted cloud vault schema.');
  }
  const key = await importRawMasterKey(cloudSubkeyBase64);
  const iv = base64ToBytes(envelope.ivBase64);
  const cipherBytes = base64ToBytes(envelope.ciphertextBase64);
  const plainBytes = await aesGcmDecryptBytes(key, iv, cipherBytes);
  return JSON.parse(new TextDecoder().decode(plainBytes)) as T;
}

/**
 * Generates an 80-bit random one-time pairing secret formatted as 4x4 readable Base32 groups
 * (e.g. "K7P2-M9QX-4R8V-N3BW"). Stretched via 100k PBKDF2 rounds + 5-min single-use TTL.
 */
export function generatePairingSecret(): string {
  return groupBy4(bytesToBase32(generateSecureRandomBytes(10)));
}

/**
 * Generates a short lookup handle stored by the PC Daemon for a pending pairing offer
 * (e.g. "7K4P-9M2X"). Does NOT unlock the envelope without `pairingSecret`.
 */
export function generatePairingShortCode(): string {
  return groupBy4(bytesToBase32(generateSecureRandomBytes(5)));
}

function normalizeSecret(secret: string): string {
  return secret.toUpperCase().replace(/[\s-]+/g, '');
}

/**
 * Encrypts a `PairingEnvelopePayload` client-side so the PC Daemon can relay it zero-knowledge
 * without ever seeing the Vault's Safe Master Key.
 */
export async function createEncryptedPairingOffer(
  payload: Omit<PairingEnvelopePayload, 'schema' | 'createdAt'>,
  pairingSecret: string,
  options?: {
    shortCode?: string;
    ttlMs?: number;
    now?: number;
  }
): Promise<EncryptedPairingOffer> {
  const now = options?.now ?? Date.now();
  const ttlMs = options?.ttlMs ?? DEFAULT_PAIRING_TTL_MS;
  const shortCode = options?.shortCode ?? generatePairingShortCode();

  const fullPayload: PairingEnvelopePayload = {
    ...payload,
    schema: 'aok-pairing-v1',
    createdAt: now,
  };

  const salt = generateSecureRandomBytes(16);
  const iv = generateSecureRandomBytes(12);
  const transportKey = await derivePbkdf2AesKey(
    normalizeSecret(pairingSecret),
    salt,
    PAIRING_PBKDF2_ITERATIONS
  );

  const encoded = new TextEncoder().encode(JSON.stringify(fullPayload));
  const cipherBytes = await aesGcmEncryptBytes(transportKey, iv, encoded);

  return {
    shortCode: shortCode.toUpperCase(),
    vaultId: payload.vaultId,
    saltBase64: bytesToBase64(salt),
    ivBase64: bytesToBase64(iv),
    ciphertextBase64: bytesToBase64(cipherBytes),
    expiresAt: now + ttlMs,
  };
}

/**
 * Decrypts an `EncryptedPairingOffer` locally on the joining device using `pairingSecret`.
 */
export async function decryptPairingOffer(
  offer: EncryptedPairingOffer,
  pairingSecret: string
): Promise<PairingEnvelopePayload> {
  const salt = base64ToBytes(offer.saltBase64);
  const iv = base64ToBytes(offer.ivBase64);
  const cipherBytes = base64ToBytes(offer.ciphertextBase64);

  const transportKey = await derivePbkdf2AesKey(
    normalizeSecret(pairingSecret),
    salt,
    PAIRING_PBKDF2_ITERATIONS
  );

  try {
    const plainBytes = await aesGcmDecryptBytes(transportKey, iv, cipherBytes);
    const parsed = JSON.parse(new TextDecoder().decode(plainBytes)) as PairingEnvelopePayload;
    if (!parsed || parsed.schema !== 'aok-pairing-v1' || !parsed.vaultId) {
      throw new Error('Invalid pairing payload.');
    }
    if (parsed.rawSafeMasterKeyBase64 && parsed.safeKeyFingerprint) {
      const actualFp = computeSafeKeyFingerprint(parsed.rawSafeMasterKeyBase64);
      if (actualFp !== parsed.safeKeyFingerprint) {
        throw new Error('Safe key fingerprint verification failed.');
      }
    }
    return parsed;
  } catch (err) {
    if (err instanceof Error && err.message.includes('fingerprint')) {
      throw err;
    }
    throw new Error('Invalid pairing secret or corrupted pairing offer.');
  }
}

/**
 * Encodes pairing data into a compact QR URI (`aokpair://v1?u=...&c=...&s=...`) that works both
 * as a scannable QR code on Mobile and as a copy/paste text code on Web or camera-less devices.
 */
export function encodePairingQrPayload(data: PairingQrData): string {
  const cleanUrl = data.daemonUrl.trim().replace(/\/+$/, '');
  const code = data.shortCode.trim().toUpperCase();
  const secret = data.pairingSecret.trim().toUpperCase();
  return `aokpair://v1?u=${encodeURIComponent(cleanUrl)}&c=${encodeURIComponent(code)}&s=${encodeURIComponent(secret)}`;
}

/**
 * Formats a concise human-readable text code (`<shortCode> / <pairingSecret>`) shown alongside the QR code.
 */
export function formatHumanPairingCode(shortCode: string, pairingSecret: string): string {
  return `${shortCode.trim().toUpperCase()} / ${pairingSecret.trim().toUpperCase()}`;
}

/**
 * Parses either:
 * 1. A scanned/pasted `aokpair://v1?u=...&c=...&s=...` QR URI, OR
 * 2. A manually entered `<shortCode> / <pairingSecret>` (or space/colon separated) pair
 *    combined with `fallbackDaemonUrl`.
 */
export function parsePairingInput(
  rawInput: string,
  fallbackDaemonUrl?: string
): PairingQrData {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new Error('Please scan a QR code or enter a pairing code.');
  }

  if (trimmed.toLowerCase().startsWith('aokpair://')) {
    const queryIdx = trimmed.indexOf('?');
    if (queryIdx === -1) {
      throw new Error('Malformed pairing QR URI.');
    }
    const queryStr = trimmed.slice(queryIdx + 1);
    const params = new Map<string, string>();
    for (const part of queryStr.split('&')) {
      const eqIdx = part.indexOf('=');
      if (eqIdx === -1) continue;
      const k = decodeURIComponent(part.slice(0, eqIdx));
      const v = decodeURIComponent(part.slice(eqIdx + 1));
      params.set(k, v);
    }

    const daemonUrl = (params.get('u') || fallbackDaemonUrl || '').trim().replace(/\/+$/, '');
    const shortCode = (params.get('c') || '').trim().toUpperCase();
    const pairingSecret = (params.get('s') || '').trim().toUpperCase();

    if (!daemonUrl || !shortCode || !pairingSecret) {
      throw new Error('Pairing QR code is missing PC URL, short code, or pairing secret.');
    }

    return { daemonUrl, shortCode, pairingSecret };
  }

  // Manual text form: "7K4P-9M2X / K7P2-M9QX-4R8V-N3BW" or "7K4P-9M2X K7P2-M9QX-4R8V-N3BW"
  const parts = trimmed
    .split(/[/:|\s]+/)
    .map((p) => p.trim())
    .filter(Boolean);

  if (parts.length === 2) {
    const daemonUrl = (fallbackDaemonUrl || '').trim().replace(/\/+$/, '');
    if (!daemonUrl) {
      throw new Error('Please enter your Personal PC LAN URL along with the pairing code.');
    }
    return {
      daemonUrl,
      shortCode: parts[0].toUpperCase(),
      pairingSecret: parts[1].toUpperCase(),
    };
  }

  if (parts.length >= 3 && /^https?:\/\//i.test(parts[0])) {
    return {
      daemonUrl: parts[0].replace(/\/+$/, ''),
      shortCode: parts[1].toUpperCase(),
      pairingSecret: parts[2].toUpperCase(),
    };
  }

  throw new Error(
    'Unrecognized pairing code format. Paste the full `aokpair://...` text or `<Code> / <Secret>`.'
  );
}
