import { Platform } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';
import * as SQLite from 'expo-sqlite';
import {
  BackupTargetConfig,
  DeviceProfile,
  ExternalMarkdownFileInput,
  Note,
  SafeConfig,
  VaultIdentity,
  createLocalDeviceProfile,
  createNewNote,
  createVaultIdentity,
  exportNoteToFileArtifact,
  parseNoteFromJsonArtifact,
  reconcileSqliteWithMirroredFiles,
  sanitizeFileName,
} from '@aoknotes/core';

const SQLITE_DB_NAME = 'aoknotes_mobile.db';
const DEFAULT_VAULT_FOLDER_NAME = 'AOKnotes';
const WEB_FALLBACK_NOTES_KEY = 'aoknotes_mobile_notes_v1';
const WEB_FALLBACK_META_PREFIX = 'aoknotes_mobile_meta_';

export interface MobileFileSyncConfig {
  /** Whether live file mirroring to the AOKnotes folder is enabled */
  enabled: boolean;
  /** Default folder name created inside documentDirectory or external storage */
  folderName: string;
  /** Write lossless .aok.json files (preserves version deltas, HLC clocks, colors, and Safe ciphertext) */
  mirrorJson: boolean;
  /** Write human-readable .md files with YAML frontmatter (editable by external Markdown apps) */
  mirrorMarkdown: boolean;
  /** Optional Android SAF external directory URI chosen by the user in Settings */
  externalDirectoryUri?: string | null;
  /** Timestamp of last file mirror / folder reconciliation */
  lastReconciledAt?: number;
}

export const DEFAULT_MOBILE_FILE_SYNC_CONFIG: MobileFileSyncConfig = {
  enabled: true,
  folderName: DEFAULT_VAULT_FOLDER_NAME,
  mirrorJson: true,
  mirrorMarkdown: true,
  externalDirectoryUri: null,
};

export const DEFAULT_MOBILE_SAFE_CONFIG: SafeConfig = {
  isConfigured: false,
  pinSalt: '',
  wrappedMasterKeyIv: '',
  wrappedMasterKey: '',
  verificationCipher: '',
  verificationIv: '',
  biometricsEnabled: true,
  updatedAt: 0,
};

export const DEFAULT_MOBILE_BACKUP_TARGETS: BackupTargetConfig[] = [
  {
    id: 'pc-lan',
    type: 'pc-local',
    displayName: 'Personal PC (Local Wi-Fi / LAN)',
    enabled: true,
    autoSyncWhenAvailable: true,
    endpointUrl: 'http://192.168.1.100:4545',
    encryptBeforeUpload: false,
  },
  {
    id: 'user-cloud-gdrive',
    type: 'user-cloud-gdrive',
    displayName: 'Google Drive / Cloud Storage',
    enabled: false,
    autoSyncWhenAvailable: false,
    endpointUrl: 'local-cloud-sim://gdrive-aoknotes-vault',
    bucketOrFolder: '/AOKnotes',
    encryptBeforeUpload: true,
  },
  {
    id: 'user-cloud-webdav',
    type: 'user-cloud-webdav',
    displayName: 'WebDAV / Nextcloud / S3 Vault',
    enabled: false,
    autoSyncWhenAvailable: false,
    endpointUrl: 'local-cloud-sim://webdav-aoknotes-vault',
    bucketOrFolder: '/AOKnotes',
    encryptBeforeUpload: true,
  },
];

export function createMobileSeedNotes(): Note[] {
  return [
    createNewNote({
      id: 'mobile-welcome',
      title: 'AOKnotes Phone App',
      content: [
        '# Local-First Mobile Notes (Hybrid SQLite + File Mirror)',
        '- Every edit persists automatically to local SQLite and mirrors to your `AOKnotes` folder as both `.aok.json` and `.md` files',
        '- Edit `.md` files outside the app and they automatically reconcile into SQLite with full Version History',
        '- Locked notes grouped in Safe (1 login unlocks all)',
        '- Snooze Delete brings back deleted notes automatically',
      ].join('\n'),
      color: '#fef3c7',
      pinned: true,
      tags: ['mobile', 'local-first'],
    }),
  ];
}

let dbPromise: Promise<SQLite.SQLiteDatabase | null> | null = null;

async function getSqliteDb(): Promise<SQLite.SQLiteDatabase | null> {
  if (Platform.OS === 'web') {
    return null;
  }
  if (!dbPromise) {
    dbPromise = (async () => {
      try {
        const db = await SQLite.openDatabaseAsync(SQLITE_DB_NAME);
        await db.execAsync(`
          PRAGMA journal_mode = WAL;
          CREATE TABLE IF NOT EXISTS notes (
            id TEXT PRIMARY KEY NOT NULL,
            updated_at INTEGER NOT NULL,
            hlc_timestamp TEXT NOT NULL,
            status TEXT NOT NULL,
            in_safe INTEGER NOT NULL DEFAULT 0,
            json_payload TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS meta (
            key TEXT PRIMARY KEY NOT NULL,
            json_value TEXT NOT NULL
          );
        `);
        return db;
      } catch {
        return null;
      }
    })();
  }
  return dbPromise;
}

/**
 * Returns the resolved base URI of the local `AOKnotes` vault directory inside `FileSystem.documentDirectory`.
 */
export function getInternalVaultDirectoryUri(
  folderName = DEFAULT_VAULT_FOLDER_NAME
): string {
  const safeFolder = (folderName || DEFAULT_VAULT_FOLDER_NAME).replace(/[^a-zA-Z0-9-_ ]+/g, '').trim() || DEFAULT_VAULT_FOLDER_NAME;
  const base = FileSystem.documentDirectory ?? FileSystem.cacheDirectory ?? '';
  return `${base}${safeFolder}/`;
}

async function ensureInternalVaultDirectories(folderName = DEFAULT_VAULT_FOLDER_NAME): Promise<{
  rootDir: string;
  notesJsonDir: string;
  markdownDir: string;
} | null> {
  if (Platform.OS === 'web' || !FileSystem.documentDirectory) {
    return null;
  }
  const rootDir = getInternalVaultDirectoryUri(folderName);
  const notesJsonDir = `${rootDir}notes/`;
  const markdownDir = `${rootDir}markdown/`;

  try {
    await FileSystem.makeDirectoryAsync(notesJsonDir, { intermediates: true });
    await FileSystem.makeDirectoryAsync(markdownDir, { intermediates: true });
    return { rootDir, notesJsonDir, markdownDir };
  } catch {
    return null;
  }
}

function getMarkdownFileNameForNote(note: Note): string {
  const slug = sanitizeFileName(note.title || 'untitled-note');
  const safeId = note.id.replace(/[^a-zA-Z0-9-_]/g, '-');
  return `${slug}--${safeId}.md`;
}

function getJsonFileNameForNote(note: Note): string {
  const safeId = note.id.replace(/[^a-zA-Z0-9-_]/g, '-');
  return `${safeId}.aok.json`;
}

/**
 * Reads all `.aok.json` and `.md` files currently stored in the internal `AOKnotes/` vault directory.
 */
async function readMirroredFilesFromInternalVault(
  folderName = DEFAULT_VAULT_FOLDER_NAME
): Promise<{
  jsonFileNotes: Note[];
  markdownFiles: ExternalMarkdownFileInput[];
}> {
  const dirs = await ensureInternalVaultDirectories(folderName);
  if (!dirs) {
    return { jsonFileNotes: [], markdownFiles: [] };
  }

  const jsonFileNotes: Note[] = [];
  const markdownFiles: ExternalMarkdownFileInput[] = [];

  try {
    const jsonEntries = await FileSystem.readDirectoryAsync(dirs.notesJsonDir);
    for (const entry of jsonEntries) {
      if (!entry.endsWith('.json')) continue;
      try {
        const raw = await FileSystem.readAsStringAsync(`${dirs.notesJsonDir}${entry}`, {
          encoding: FileSystem.EncodingType.UTF8,
        });
        const parsed = parseNoteFromJsonArtifact(raw);
        if (parsed) {
          jsonFileNotes.push(parsed);
        }
      } catch {
        // skip unreadable file
      }
    }
  } catch {
    // directory empty or not readable yet
  }

  try {
    const mdEntries = await FileSystem.readDirectoryAsync(dirs.markdownDir);
    for (const entry of mdEntries) {
      if (!entry.endsWith('.md') && !entry.endsWith('.markdown')) continue;
      try {
        const fileUri = `${dirs.markdownDir}${entry}`;
        const [raw, info] = await Promise.all([
          FileSystem.readAsStringAsync(fileUri, {
            encoding: FileSystem.EncodingType.UTF8,
          }),
          FileSystem.getInfoAsync(fileUri),
        ]);
        const modifiedAtMs =
          info.exists && typeof info.modificationTime === 'number'
            ? info.modificationTime * 1000
            : undefined;
        markdownFiles.push({
          fileName: entry,
          content: raw,
          modifiedAtMs,
        });
      } catch {
        // skip unreadable file
      }
    }
  } catch {
    // directory empty or not readable yet
  }

  return { jsonFileNotes, markdownFiles };
}

/**
 * Mirrors all notes to the `AOKnotes/` folder (both `.aok.json` and `.md` when enabled)
 * and removes stale files for notes that were permanently deleted.
 */
export async function mirrorNotesToFileSystem(
  notes: Note[],
  fileSyncConfig: MobileFileSyncConfig
): Promise<void> {
  if (!fileSyncConfig.enabled || Platform.OS === 'web') {
    return;
  }

  const dirs = await ensureInternalVaultDirectories(fileSyncConfig.folderName);
  if (!dirs) {
    return;
  }

  const expectedJsonFiles = new Set<string>();
  const expectedMdFiles = new Set<string>();

  for (const note of notes) {
    if (fileSyncConfig.mirrorJson) {
      const jsonFileName = getJsonFileNameForNote(note);
      expectedJsonFiles.add(jsonFileName);
      const artifact = exportNoteToFileArtifact(note, 'json');
      try {
        await FileSystem.writeAsStringAsync(
          `${dirs.notesJsonDir}${jsonFileName}`,
          artifact.content,
          { encoding: FileSystem.EncodingType.UTF8 }
        );
      } catch {
        // ignore transient write error
      }
    }

    // Only write plaintext Markdown mirror for non-deleted notes that are NOT encrypted inside the Safe
    if (
      fileSyncConfig.mirrorMarkdown &&
      note.status !== 'deleted' &&
      !(note.lock.inSafe && note.lock.isEncryptedAtRest)
    ) {
      const mdFileName = getMarkdownFileNameForNote(note);
      expectedMdFiles.add(mdFileName);
      const mdArtifact = exportNoteToFileArtifact(note, 'md');
      try {
        await FileSystem.writeAsStringAsync(
          `${dirs.markdownDir}${mdFileName}`,
          mdArtifact.content,
          { encoding: FileSystem.EncodingType.UTF8 }
        );
      } catch {
        // ignore transient write error
      }
    }
  }

  // Clean up stale files (e.g., if a note was renamed, moved into Safe, or permanently deleted)
  try {
    const existingJson = await FileSystem.readDirectoryAsync(dirs.notesJsonDir);
    for (const f of existingJson) {
      if (f.endsWith('.json') && !expectedJsonFiles.has(f)) {
        await FileSystem.deleteAsync(`${dirs.notesJsonDir}${f}`, { idempotent: true });
      }
    }
  } catch {
    // ignore cleanup error
  }

  try {
    const existingMd = await FileSystem.readDirectoryAsync(dirs.markdownDir);
    for (const f of existingMd) {
      if ((f.endsWith('.md') || f.endsWith('.markdown')) && !expectedMdFiles.has(f)) {
        await FileSystem.deleteAsync(`${dirs.markdownDir}${f}`, { idempotent: true });
      }
    }
  } catch {
    // ignore cleanup error
  }
}

/**
 * Loads a metadata value from SQLite (or localStorage on web).
 */
export async function loadMobileMeta<T>(key: string): Promise<T | null> {
  const db = await getSqliteDb();
  if (!db) {
    if (typeof localStorage !== 'undefined') {
      try {
        const raw = localStorage.getItem(`${WEB_FALLBACK_META_PREFIX}${key}`);
        return raw ? (JSON.parse(raw) as T) : null;
      } catch {
        return null;
      }
    }
    return null;
  }

  try {
    const row = await db.getFirstAsync<{ json_value: string }>(
      'SELECT json_value FROM meta WHERE key = ?',
      [key]
    );
    return row ? (JSON.parse(row.json_value) as T) : null;
  } catch {
    return null;
  }
}

/**
 * Saves a metadata value to SQLite (or localStorage on web).
 */
export async function saveMobileMeta<T>(key: string, value: T): Promise<void> {
  const serialized = JSON.stringify(value);
  const db = await getSqliteDb();
  if (!db) {
    if (typeof localStorage !== 'undefined') {
      try {
        localStorage.setItem(`${WEB_FALLBACK_META_PREFIX}${key}`, serialized);
      } catch {
        // ignore quota errors
      }
    }
    return;
  }

  try {
    await db.runAsync(
      'INSERT OR REPLACE INTO meta (key, json_value) VALUES (?, ?)',
      [key, serialized]
    );
  } catch {
    // ignore write error
  }
}

/**
 * Reads all notes currently stored in SQLite (or localStorage on web).
 */
async function readAllNotesFromSqlite(): Promise<Note[]> {
  const db = await getSqliteDb();
  if (!db) {
    if (typeof localStorage !== 'undefined') {
      try {
        const raw = localStorage.getItem(WEB_FALLBACK_NOTES_KEY);
        if (raw) {
          return JSON.parse(raw) as Note[];
        }
      } catch {
        // fall through
      }
    }
    return [];
  }

  try {
    const rows = await db.getAllAsync<{ json_payload: string }>(
      'SELECT json_payload FROM notes ORDER BY updated_at DESC'
    );
    const parsed: Note[] = [];
    for (const r of rows) {
      try {
        parsed.push(JSON.parse(r.json_payload) as Note);
      } catch {
        // skip corrupted row
      }
    }
    return parsed;
  } catch {
    return [];
  }
}

/**
 * Writes the full array of notes into SQLite inside a transaction.
 */
async function writeAllNotesToSqlite(notes: Note[]): Promise<void> {
  const db = await getSqliteDb();
  if (!db) {
    if (typeof localStorage !== 'undefined') {
      try {
        localStorage.setItem(WEB_FALLBACK_NOTES_KEY, JSON.stringify(notes));
      } catch {
        // ignore
      }
    }
    return;
  }

  try {
    await db.withTransactionAsync(async () => {
      await db.runAsync('DELETE FROM notes');
      for (const note of notes) {
        await db.runAsync(
          `INSERT OR REPLACE INTO notes (id, updated_at, hlc_timestamp, status, in_safe, json_payload)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [
            note.id,
            note.updatedAt,
            note.hlcTimestamp,
            note.status,
            note.lock.inSafe ? 1 : 0,
            JSON.stringify(note),
          ]
        );
      }
    });
  } catch {
    // ignore transaction error
  }
}

/**
 * Persists notes to SQLite AND mirrors them as `.aok.json` and `.md` files in the `AOKnotes` folder.
 */
export async function persistMobileNotes(
  notes: Note[],
  fileSyncConfig: MobileFileSyncConfig = DEFAULT_MOBILE_FILE_SYNC_CONFIG
): Promise<void> {
  await writeAllNotesToSqlite(notes);
  await mirrorNotesToFileSystem(notes, fileSyncConfig);
}

/**
 * Reconciles SQLite with any external edits made to `.md` or `.aok.json` files inside the `AOKnotes/` folder.
 * Automatically called on app startup, when returning to foreground (`AppState === 'active'`), or manually from Settings.
 */
export async function reconcileMobileVaultWithFiles(
  currentNotes: Note[],
  fileSyncConfig: MobileFileSyncConfig
): Promise<{
  notes: Note[];
  changed: boolean;
  externalMarkdownUpdatesCount: number;
  externalMarkdownImportsCount: number;
  pulledFromJsonCount: number;
}> {
  if (!fileSyncConfig.enabled || Platform.OS === 'web') {
    return {
      notes: currentNotes,
      changed: false,
      externalMarkdownUpdatesCount: 0,
      externalMarkdownImportsCount: 0,
      pulledFromJsonCount: 0,
    };
  }

  const { jsonFileNotes, markdownFiles } = await readMirroredFilesFromInternalVault(
    fileSyncConfig.folderName
  );

  if (jsonFileNotes.length === 0 && markdownFiles.length === 0) {
    // Ensure files exist on disk for existing SQLite notes
    await mirrorNotesToFileSystem(currentNotes, fileSyncConfig);
    return {
      notes: currentNotes,
      changed: false,
      externalMarkdownUpdatesCount: 0,
      externalMarkdownImportsCount: 0,
      pulledFromJsonCount: 0,
    };
  }

  const reconciled = reconcileSqliteWithMirroredFiles({
    sqliteNotes: currentNotes,
    jsonFileNotes,
    markdownFiles,
    deviceId: 'mobile-local',
  });

  if (reconciled.changed) {
    await persistMobileNotes(reconciled.mergedNotes, fileSyncConfig);
  }

  return {
    notes: reconciled.mergedNotes,
    changed: reconciled.changed,
    externalMarkdownUpdatesCount: reconciled.externalMarkdownUpdatesCount,
    externalMarkdownImportsCount: reconciled.externalMarkdownImportsCount,
    pulledFromJsonCount: reconciled.pulledFromJsonCount,
  };
}

/**
 * Prompts the user to pick an external folder on Android via StorageAccessFramework (defaults to AOKnotes)
 * and copies/exports current `.aok.json` and `.md` files into it.
 */
export async function selectAndSyncExternalAndroidFolder(
  notes: Note[],
  currentConfig: MobileFileSyncConfig
): Promise<{
  updatedConfig: MobileFileSyncConfig;
  exportedCount: number;
  selectedUri: string | null;
}> {
  if (Platform.OS !== 'android' || !FileSystem.StorageAccessFramework) {
    return {
      updatedConfig: currentConfig,
      exportedCount: 0,
      selectedUri: getInternalVaultDirectoryUri(currentConfig.folderName),
    };
  }

  const permissions =
    await FileSystem.StorageAccessFramework.requestDirectoryPermissionsAsync();
  if (!permissions.granted) {
    return {
      updatedConfig: currentConfig,
      exportedCount: 0,
      selectedUri: null,
    };
  }

  const directoryUri = permissions.directoryUri;
  let exportedCount = 0;

  for (const note of notes) {
    if (currentConfig.mirrorJson) {
      try {
        const artifact = exportNoteToFileArtifact(note, 'json');
        const fileUri = await FileSystem.StorageAccessFramework.createFileAsync(
          directoryUri,
          getJsonFileNameForNote(note),
          'application/json'
        );
        await FileSystem.writeAsStringAsync(fileUri, artifact.content, {
          encoding: FileSystem.EncodingType.UTF8,
        });
        exportedCount++;
      } catch {
        // skip individual file failure
      }
    }

    if (
      currentConfig.mirrorMarkdown &&
      !(note.lock.inSafe && note.lock.isEncryptedAtRest)
    ) {
      try {
        const mdArtifact = exportNoteToFileArtifact(note, 'md');
        const fileUri = await FileSystem.StorageAccessFramework.createFileAsync(
          directoryUri,
          getMarkdownFileNameForNote(note),
          'text/markdown'
        );
        await FileSystem.writeAsStringAsync(fileUri, mdArtifact.content, {
          encoding: FileSystem.EncodingType.UTF8,
        });
        exportedCount++;
      } catch {
        // skip individual file failure
      }
    }
  }

  const updatedConfig: MobileFileSyncConfig = {
    ...currentConfig,
    externalDirectoryUri: directoryUri,
    lastReconciledAt: Date.now(),
  };
  await saveMobileMeta('fileSyncConfig', updatedConfig);

  return {
    updatedConfig,
    exportedCount,
    selectedUri: directoryUri,
  };
}

/**
 * Archives undecryptable old local Safe notes into a timestamped backup file inside the `AOKnotes/`
 * folder when the user chooses "Keep Paired Vault Key Only" during a dual-Safe conflict.
 */
export async function archiveUnmergedSafeNotesLocally(
  oldSafeNotes: Note[],
  oldSafeKeyFingerprint?: string,
  folderName = DEFAULT_VAULT_FOLDER_NAME
): Promise<string | null> {
  if (Platform.OS === 'web' || !FileSystem.documentDirectory) {
    return null;
  }
  const dirs = await ensureInternalVaultDirectories(folderName);
  if (!dirs) return null;

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupUri = `${dirs.rootDir}unmerged-safe-backup-${stamp}.aok.json`;
  await FileSystem.writeAsStringAsync(
    backupUri,
    JSON.stringify(
      {
        schema: 'aoknotes-unmerged-safe-backup-v1',
        archivedAt: Date.now(),
        oldSafeKeyFingerprint,
        notes: oldSafeNotes,
      },
      null,
      2
    ),
    { encoding: FileSystem.EncodingType.UTF8 }
  );
  return backupUri;
}

export async function loadOrCreateMobileDeviceProfile(): Promise<DeviceProfile> {
  const existing = await loadMobileMeta<DeviceProfile>('deviceProfile');
  if (existing && existing.deviceId) {
    return existing;
  }
  const platform =
    Platform.OS === 'ios' ? 'ios' : Platform.OS === 'android' ? 'android' : 'web';
  const defaultName =
    Platform.OS === 'ios'
      ? 'iPhone / iPad'
      : Platform.OS === 'android'
        ? 'Android Phone'
        : 'Mobile Web Preview';
  const created = createLocalDeviceProfile(platform, defaultName);
  await saveMobileMeta('deviceProfile', created);
  return created;
}

export async function loadOrCreateMobileVaultIdentity(
  device: DeviceProfile
): Promise<VaultIdentity> {
  const existing = await loadMobileMeta<VaultIdentity>('vaultIdentity');
  if (existing && existing.vaultId) {
    return existing;
  }
  const created = createVaultIdentity(device);
  await saveMobileMeta('vaultIdentity', created);
  return created;
}

/**
 * Loads the complete Mobile Vault on app startup:
 * - Loads `deviceProfile`, `vaultIdentity`, `safeConfig`, `backupTargets`, and `fileSyncConfig` from SQLite `meta`.
 * - Loads `notes` from SQLite `notes` table.
 * - Reconciles against the `AOKnotes/` mirrored `.aok.json` and `.md` files (so even if SQLite was cleared
 *   or an external `.md` file was edited while the app was closed, all changes are loaded!).
 */
export async function loadInitialMobileVault(): Promise<{
  notes: Note[];
  safeConfig: SafeConfig;
  backupTargets: BackupTargetConfig[];
  fileSyncConfig: MobileFileSyncConfig;
  deviceProfile: DeviceProfile;
  vaultIdentity: VaultIdentity;
  reconcileSummary?: string;
}> {
  const deviceProfile = await loadOrCreateMobileDeviceProfile();
  const [loadedSafe, loadedTargets, loadedFileSync, seededFlag, sqliteNotes, vaultIdentity] =
    await Promise.all([
      loadMobileMeta<SafeConfig>('safeConfig'),
      loadMobileMeta<BackupTargetConfig[]>('backupTargets'),
      loadMobileMeta<MobileFileSyncConfig>('fileSyncConfig'),
      loadMobileMeta<boolean>('seeded'),
      readAllNotesFromSqlite(),
      loadOrCreateMobileVaultIdentity(deviceProfile),
    ]);

  const safeConfig = loadedSafe ?? DEFAULT_MOBILE_SAFE_CONFIG;
  const backupTargets =
    loadedTargets && loadedTargets.length > 0
      ? loadedTargets
      : DEFAULT_MOBILE_BACKUP_TARGETS;
  const fileSyncConfig = loadedFileSync ?? DEFAULT_MOBILE_FILE_SYNC_CONFIG;

  const { jsonFileNotes, markdownFiles } = await readMirroredFilesFromInternalVault(
    fileSyncConfig.folderName
  );

  // If SQLite is empty and no files exist on disk yet, seed initial welcome note once
  if (
    sqliteNotes.length === 0 &&
    jsonFileNotes.length === 0 &&
    markdownFiles.length === 0 &&
    !seededFlag
  ) {
    const initial = createMobileSeedNotes();
    await persistMobileNotes(initial, fileSyncConfig);
    await saveMobileMeta('seeded', true);
    await saveMobileMeta('fileSyncConfig', fileSyncConfig);
    return {
      notes: initial,
      safeConfig,
      backupTargets,
      fileSyncConfig,
      deviceProfile,
      vaultIdentity,
    };
  }

  // Reconcile SQLite notes with `.aok.json` and `.md` files in `AOKnotes/`
  const reconciled = reconcileSqliteWithMirroredFiles({
    sqliteNotes,
    jsonFileNotes,
    markdownFiles,
    deviceId: deviceProfile.deviceId,
  });

  await persistMobileNotes(reconciled.mergedNotes, fileSyncConfig);

  let reconcileSummary: string | undefined;
  if (
    reconciled.externalMarkdownUpdatesCount > 0 ||
    reconciled.externalMarkdownImportsCount > 0
  ) {
    reconcileSummary = `Synced external file changes from ${fileSyncConfig.folderName}/ (${reconciled.externalMarkdownUpdatesCount} updated, ${reconciled.externalMarkdownImportsCount} imported)`;
  } else if (reconciled.pulledFromJsonCount > 0) {
    reconcileSummary = `Restored ${reconciled.pulledFromJsonCount} note(s) from ${fileSyncConfig.folderName}/ folder`;
  }

  return {
    notes: reconciled.mergedNotes,
    safeConfig,
    backupTargets,
    fileSyncConfig,
    deviceProfile,
    vaultIdentity,
    reconcileSummary,
  };
}
