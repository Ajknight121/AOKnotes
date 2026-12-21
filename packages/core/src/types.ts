export type NoteStatus = 'active' | 'archived' | 'trashed' | 'snooze_deleted' | 'deleted';

export type VersionBucket = 'recent' | 'daily' | 'weekly';

export interface LinePatchOp {
  type: 'keep' | 'insert' | 'delete';
  /** Start line index in the target document */
  lineIndex: number;
  /** Lines removed from the newer version (to reconstruct the older version) */
  deletedCount?: number;
  /** Lines restored into the older version */
  lines?: string[];
}

export interface NoteVersionDelta {
  id: string;
  timestamp: number;
  summary: string;
  /** Compact JSON-serialized LinePatchOp[] transforming the next version back to this version */
  patch: string;
  byteSize: number;
  charCountAtVersion: number;
  bucket: VersionBucket;
}

export interface NoteLockMetadata {
  /** Whether the note is stored inside the unified "Safe" vault */
  inSafe: boolean;
  /** Whether the content field currently holds AES-256-GCM ciphertext */
  isEncryptedAtRest: boolean;
  /** AES-GCM initialization vector (base64) for this note's content */
  iv?: string;
  /** AES-GCM initialization vector (base64) for encrypted title in Safe */
  titleIv?: string;
}

/**
 * Global Safe Configuration stored per device/vault.
 * All locked notes live together in the "Safe" and share a single Safe Master Key
 * wrapped by the user's Safe PIN (and optionally hardware biometrics).
 */
export interface SafeConfig {
  isConfigured: boolean;
  /** Base64 PBKDF2 salt used to derive the PIN key-encryption-key (KEK) */
  pinSalt: string;
  /** Base64 IV used when wrapping the Safe Master Key with the PIN KEK */
  wrappedMasterKeyIv: string;
  /** Base64 AES-256-GCM wrapped Safe Master Key */
  wrappedMasterKey: string;
  /** Verification token encrypted with the Safe Master Key ("AOK_SAFE_OK") */
  verificationCipher: string;
  verificationIv: string;
  /** Whether biometric unlock (FaceID / TouchID / WebAuthn) is enabled for the Safe */
  biometricsEnabled: boolean;
  /** Optional credential or biometric key identifier */
  biometricKeyId?: string;
  /** Non-secret 16-char hex SHA-256 prefix of the 256-bit Safe Master Key for mismatch detection */
  safeKeyFingerprint?: string;
  updatedAt: number;
}

export interface Note {
  id: string;
  title: string;
  /** Plain text / Markdown when unlocked; AES-256-GCM base64 ciphertext when encrypted in Safe */
  content: string;
  /** Fast card preview snippet (redacted when note is in Safe) */
  preview: string;
  color: string;
  pinned: boolean;
  tags: string[];
  status: NoteStatus;
  createdAt: number;
  updatedAt: number;
  deletedAt?: number;
  /** Timestamp (ms) when a note was permanently deleted (tombstone for sync) */
  permanentlyDeletedAt?: number;
  /** Timestamp (ms) when a snooze-deleted note automatically returns to 'active' */
  snoozeUntil?: number;
  /** Optional flag indicating the note was recently restored from Snooze Delete */
  restoredFromSnoozeAt?: number;
  /** Hybrid Logical Clock timestamp for deterministic PC & Cloud delta sync */
  hlcTimestamp: string;
  deviceId: string;
  lock: NoteLockMetadata;
  versions: NoteVersionDelta[];
}

export type BackupTargetType =
  | 'pc-local'
  | 'user-cloud-webdav'
  | 'user-cloud-s3'
  | 'user-cloud-gdrive'
  | 'self-hosted-rest';

export interface BackupTargetConfig {
  id: string;
  type: BackupTargetType;
  displayName: string;
  enabled: boolean;
  autoSyncWhenAvailable: boolean;
  endpointUrl: string;
  pairingTokenOrApiKey?: string;
  bucketOrFolder?: string;
  encryptBeforeUpload: boolean;
  lastSyncedAt?: number;
  lastSyncCursor?: string;
}

export type DevicePlatform = 'web' | 'ios' | 'android' | 'pc-daemon';

export interface DeviceProfile {
  /** Persistent unique ID per app install (e.g. "web-9f3a2c1b") */
  deviceId: string;
  /** User-friendly device name shown in paired devices list */
  deviceName: string;
  platform: DevicePlatform;
  createdAt: number;
  lastSyncedAt?: number;
}

export interface VaultIdentity {
  /** Persistent cryptographic vault identifier shared across paired devices */
  vaultId: string;
  vaultName: string;
  createdAt: number;
  /** Non-secret 16-char hex SHA-256 prefix of the shared 256-bit Safe Master Key */
  safeKeyFingerprint?: string;
  pairedDevices: DeviceProfile[];
}

export interface PairingEnvelopePayload {
  schema: 'aok-pairing-v1';
  vaultId: string;
  vaultName: string;
  /** Present when Safe is configured on the source device */
  rawSafeMasterKeyBase64?: string;
  safeKeyFingerprint?: string;
  lanPairingToken?: string;
  createdAt: number;
}

export interface EncryptedPairingOffer {
  /** Short lookup code held by the PC Daemon (e.g. "7K4P-9M2X") */
  shortCode: string;
  vaultId: string;
  saltBase64: string;
  ivBase64: string;
  ciphertextBase64: string;
  expiresAt: number;
}

export interface PairingQrData {
  daemonUrl: string;
  shortCode: string;
  pairingSecret: string;
}

export interface SyncVaultContext {
  vaultId?: string;
  vaultName?: string;
  device?: DeviceProfile;
  safeKeyFingerprint?: string;
  /** Derived Cloud E2EE subkey (base64) used when target.encryptBeforeUpload is true */
  cloudSubkeyBase64?: string;
}

export interface BackupSyncResult {
  targetId: string;
  syncedAt: number;
  pushedCount: number;
  pulledCount: number;
  mode: 'auto' | 'manual-onetime' | 'desktop-share';
  snapshotPath?: string;
  vaultMeta?: VaultIdentity;
}

export interface BackupProvider {
  readonly id: string;
  readonly type: BackupTargetType;
  readonly displayName: string;
  testConnection(): Promise<{
    online: boolean;
    details?: string;
    vaultId?: string;
    safeKeyFingerprint?: string;
    pairedDevices?: DeviceProfile[];
    lanAddresses?: string[];
  }>;
  syncDelta(
    localNotes: Note[],
    lastSyncCursor?: string,
    context?: SyncVaultContext
  ): Promise<{
    mergedNotes: Note[];
    newCursor: string;
    result: BackupSyncResult;
    vaultMeta?: VaultIdentity;
  }>;
  manualOneTimeBackup(localNotes: Note[]): Promise<BackupSyncResult>;
  shareNoteToDesktop?(
    note: Note,
    format: 'md' | 'txt' | 'json'
  ): Promise<{ savedPath: string; fileName: string }>;
}
