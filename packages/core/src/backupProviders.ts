import {
  BackupProvider,
  BackupSyncResult,
  BackupTargetConfig,
  BackupTargetType,
  DeviceProfile,
  EncryptedPairingOffer,
  Note,
  SyncVaultContext,
  VaultIdentity,
} from './types';
import { advanceHlcTimestamp } from './hlc';
import {
  exportNoteToFileArtifact,
  parseNoteFromMarkdownArtifact,
} from './exportEngine';
import { recordNoteVersionAndCompact } from './versioning';
import {
  EncryptedCloudVaultEnvelope,
  decryptCloudVaultPayload,
  encryptCloudVaultPayload,
} from './vaultIdentity';

export { advanceHlcTimestamp };

export class VaultMismatchError extends Error {
  readonly daemonVaultId: string;
  readonly daemonSafeKeyFingerprint?: string;

  constructor(daemonVaultId: string, daemonSafeKeyFingerprint?: string) {
    super(
      `Personal PC belongs to a different vault (${daemonVaultId}). Pair this device or import its Recovery Key to join that vault.`
    );
    this.name = 'VaultMismatchError';
    this.daemonVaultId = daemonVaultId;
    this.daemonSafeKeyFingerprint = daemonSafeKeyFingerprint;
  }
}

/**
 * Merges two sets of notes (e.g., device local notes + PC or Cloud notes) using HLC / updatedAt ordering.
 */
export function mergeNotesByHlc(
  localNotes: Note[],
  remoteNotes: Note[]
): {
  mergedNotes: Note[];
  pushedCount: number;
  pulledCount: number;
} {
  const localMap = new Map<string, Note>();
  for (const n of localNotes) {
    localMap.set(n.id, n);
  }

  const remoteMap = new Map<string, Note>();
  for (const r of remoteNotes) {
    remoteMap.set(r.id, r);
  }

  const allIds = new Set<string>([...localMap.keys(), ...remoteMap.keys()]);
  const mergedNotes: Note[] = [];
  let pushedCount = 0;
  let pulledCount = 0;

  for (const id of allIds) {
    const local = localMap.get(id);
    const remote = remoteMap.get(id);

    if (local && !remote) {
      mergedNotes.push(local);
      pushedCount++;
    } else if (!local && remote) {
      mergedNotes.push(remote);
      pulledCount++;
    } else if (local && remote) {
      const localKey = local.hlcTimestamp || String(local.updatedAt).padStart(15, '0');
      const remoteKey = remote.hlcTimestamp || String(remote.updatedAt).padStart(15, '0');
      if (localKey > remoteKey) {
        mergedNotes.push(local);
        pushedCount++;
      } else if (remoteKey > localKey) {
        mergedNotes.push(remote);
        pulledCount++;
      } else {
        mergedNotes.push(local);
      }
    }
  }

  mergedNotes.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return b.updatedAt - a.updatedAt;
  });

  return { mergedNotes, pushedCount, pulledCount };
}

/**
 * 1. Personal PC Local Sync & Backup Provider.
 * - Automatically syncs while the Personal PC daemon is running on the local network.
 * - Supports manual one-time snapshot backups and sharing individual notes directly to the PC desktop.
 */
export class PersonalPcSyncProvider implements BackupProvider {
  readonly id: string;
  readonly type: BackupTargetType = 'pc-local';
  readonly displayName: string;
  private readonly endpointUrl: string;
  private readonly pairingToken?: string;

  constructor(config: BackupTargetConfig) {
    this.id = config.id;
    this.displayName = config.displayName || 'Personal PC (Local Wi-Fi / LAN)';
    this.endpointUrl = config.endpointUrl.replace(/\/+$/, '');
    this.pairingToken = config.pairingTokenOrApiKey;
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.pairingToken) {
      h['X-AOK-Pairing-Token'] = this.pairingToken;
    }
    return h;
  }

  async testConnection(): Promise<{
    online: boolean;
    details?: string;
    vaultId?: string;
    safeKeyFingerprint?: string;
    pairedDevices?: DeviceProfile[];
    lanAddresses?: string[];
  }> {
    try {
      const res = await fetch(`${this.endpointUrl}/api/status`, {
        method: 'GET',
        headers: this.headers(),
      });
      if (!res.ok) {
        return { online: false, details: `HTTP ${res.status}` };
      }
      const data = (await res.json()) as {
        hostname?: string;
        vaultPath?: string;
        vaultId?: string;
        safeKeyFingerprint?: string;
        pairedDevices?: DeviceProfile[];
        lanAddresses?: string[];
      };
      return {
        online: true,
        details: `Connected to ${data.hostname || 'Personal PC'} (${data.vaultPath || 'Local Vault'})`,
        vaultId: data.vaultId,
        safeKeyFingerprint: data.safeKeyFingerprint,
        pairedDevices: data.pairedDevices,
        lanAddresses: data.lanAddresses,
      };
    } catch (err) {
      return {
        online: false,
        details: err instanceof Error ? err.message : 'PC daemon unreachable',
      };
    }
  }

  async syncDelta(
    localNotes: Note[],
    lastSyncCursor?: string,
    context?: SyncVaultContext
  ): Promise<{
    mergedNotes: Note[];
    newCursor: string;
    result: BackupSyncResult;
    vaultMeta?: VaultIdentity;
  }> {
    const res = await fetch(`${this.endpointUrl}/api/sync`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({
        notes: localNotes,
        cursor: lastSyncCursor,
        vaultId: context?.vaultId,
        vaultName: context?.vaultName,
        device: context?.device,
        safeKeyFingerprint: context?.safeKeyFingerprint,
      }),
    });

    if (res.status === 409) {
      const errBody = (await res.json().catch(() => ({}))) as {
        daemonVaultId?: string;
        daemonSafeKeyFingerprint?: string;
      };
      throw new VaultMismatchError(
        errBody.daemonVaultId || 'unknown',
        errBody.daemonSafeKeyFingerprint
      );
    }

    if (!res.ok) {
      throw new Error(`PC Sync failed with HTTP ${res.status}`);
    }

    const payload = (await res.json()) as {
      mergedNotes: Note[];
      cursor: string;
      pushedCount: number;
      pulledCount: number;
      syncedAt: number;
      vaultMeta?: VaultIdentity;
    };

    return {
      mergedNotes: payload.mergedNotes,
      newCursor: payload.cursor,
      vaultMeta: payload.vaultMeta,
      result: {
        targetId: this.id,
        syncedAt: payload.syncedAt,
        pushedCount: payload.pushedCount,
        pulledCount: payload.pulledCount,
        mode: 'auto',
        vaultMeta: payload.vaultMeta,
      },
    };
  }

  async createPairingOffer(
    offer: EncryptedPairingOffer
  ): Promise<{ shortCode: string; expiresAt: number }> {
    const res = await fetch(`${this.endpointUrl}/api/pairing/offer`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ offer }),
    });

    if (!res.ok) {
      const errBody = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(errBody.error || `Create pairing offer failed with HTTP ${res.status}`);
    }

    return (await res.json()) as { shortCode: string; expiresAt: number };
  }

  async claimPairingOffer(shortCode: string): Promise<EncryptedPairingOffer> {
    const res = await fetch(`${this.endpointUrl}/api/pairing/claim`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ shortCode: shortCode.trim().toUpperCase() }),
    });

    if (!res.ok) {
      const errBody = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(errBody.error || `Claim pairing offer failed with HTTP ${res.status}`);
    }

    const data = (await res.json()) as { offer: EncryptedPairingOffer };
    return data.offer;
  }

  async manualOneTimeBackup(localNotes: Note[]): Promise<BackupSyncResult> {
    const res = await fetch(`${this.endpointUrl}/api/backup/snapshot`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({
        notes: localNotes,
        requestedAt: Date.now(),
      }),
    });

    if (!res.ok) {
      throw new Error(`PC One-Time Backup failed with HTTP ${res.status}`);
    }

    const payload = (await res.json()) as {
      syncedAt: number;
      snapshotPath: string;
      noteCount: number;
    };

    return {
      targetId: this.id,
      syncedAt: payload.syncedAt,
      pushedCount: payload.noteCount,
      pulledCount: 0,
      mode: 'manual-onetime',
      snapshotPath: payload.snapshotPath,
    };
  }

  async shareNoteToDesktop(
    note: Note,
    format: 'md' | 'txt' | 'json'
  ): Promise<{ savedPath: string; fileName: string }> {
    const artifact = exportNoteToFileArtifact(note, format);
    const res = await fetch(`${this.endpointUrl}/api/share-to-desktop`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({
        fileName: artifact.fileName,
        content: artifact.content,
        noteId: note.id,
        title: note.title,
      }),
    });

    if (!res.ok) {
      throw new Error(`Share to Desktop failed with HTTP ${res.status}`);
    }

    return (await res.json()) as { savedPath: string; fileName: string };
  }
}

/**
 * 2. Pluggable Cloud Provider supporting both:
 *    - User's Own Cloud Storage (WebDAV / Nextcloud / S3-compatible / Google Drive AppData)
 *    - Self-Hostable Backend (REST / Supabase / PocketBase compatible)
 */
export class PluggableCloudBackupProvider implements BackupProvider {
  readonly id: string;
  readonly type: BackupTargetType;
  readonly displayName: string;
  private readonly config: BackupTargetConfig;
  private inMemoryCloudVault: Note[] = [];
  private inMemoryEncryptedBlob: EncryptedCloudVaultEnvelope | null = null;

  constructor(config: BackupTargetConfig) {
    this.id = config.id;
    this.type = config.type;
    this.displayName = config.displayName;
    this.config = config;
  }

  async testConnection(): Promise<{ online: boolean; details?: string }> {
    if (!this.config.endpointUrl) {
      return { online: false, details: 'No endpoint URL configured' };
    }
    if (this.config.endpointUrl.startsWith('local-cloud-sim://')) {
      return {
        online: true,
        details: `Ready (${this.displayName} — E2EE: ${
          this.config.encryptBeforeUpload ? 'Enabled' : 'Standard'
        })`,
      };
    }
    try {
      const res = await fetch(this.config.endpointUrl, {
        method: this.type === 'user-cloud-webdav' ? 'PROPFIND' : 'GET',
        headers: this.config.pairingTokenOrApiKey
          ? { Authorization: `Bearer ${this.config.pairingTokenOrApiKey}` }
          : undefined,
      });
      return {
        online: res.ok || res.status === 207,
        details: `HTTP ${res.status}`,
      };
    } catch (err) {
      return {
        online: false,
        details: err instanceof Error ? err.message : 'Cloud endpoint unreachable',
      };
    }
  }

  async syncDelta(
    localNotes: Note[],
    lastSyncCursor?: string,
    context?: SyncVaultContext
  ): Promise<{
    mergedNotes: Note[];
    newCursor: string;
    result: BackupSyncResult;
  }> {
    const now = Date.now();
    const useE2ee = Boolean(this.config.encryptBeforeUpload && context?.cloudSubkeyBase64);

    if (this.config.endpointUrl.startsWith('local-cloud-sim://')) {
      let remoteNotes = this.inMemoryCloudVault;
      if (useE2ee && this.inMemoryEncryptedBlob && context?.cloudSubkeyBase64) {
        const decrypted = await decryptCloudVaultPayload<{ notes: Note[] }>(
          this.inMemoryEncryptedBlob,
          context.cloudSubkeyBase64
        );
        remoteNotes = decrypted.notes ?? [];
      }

      const { mergedNotes, pushedCount, pulledCount } = mergeNotesByHlc(
        localNotes,
        remoteNotes
      );

      if (useE2ee && context?.cloudSubkeyBase64) {
        this.inMemoryEncryptedBlob = await encryptCloudVaultPayload(
          {
            vaultId: context.vaultId,
            safeKeyFingerprint: context.safeKeyFingerprint,
            notes: mergedNotes,
          },
          context.cloudSubkeyBase64
        );
        this.inMemoryCloudVault = [];
      } else {
        this.inMemoryCloudVault = mergedNotes.map((n) => ({ ...n }));
      }

      return {
        mergedNotes,
        newCursor: `cloud-cursor-${now}`,
        result: {
          targetId: this.id,
          syncedAt: now,
          pushedCount,
          pulledCount,
          mode: 'auto',
        },
      };
    }

    const requestBody =
      useE2ee && context?.cloudSubkeyBase64
        ? {
            vaultId: context.vaultId,
            safeKeyFingerprint: context.safeKeyFingerprint,
            cursor: lastSyncCursor,
            bucketOrFolder: this.config.bucketOrFolder,
            encryptedVault: await encryptCloudVaultPayload(
              {
                vaultId: context.vaultId,
                safeKeyFingerprint: context.safeKeyFingerprint,
                notes: localNotes,
              },
              context.cloudSubkeyBase64
            ),
          }
        : {
            vaultId: context?.vaultId,
            safeKeyFingerprint: context?.safeKeyFingerprint,
            notes: localNotes,
            cursor: lastSyncCursor,
            bucketOrFolder: this.config.bucketOrFolder,
          };

    // Standard REST / WebDAV / S3 JSON vault sync
    const res = await fetch(`${this.config.endpointUrl.replace(/\/+$/, '')}/sync`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(this.config.pairingTokenOrApiKey
          ? { Authorization: `Bearer ${this.config.pairingTokenOrApiKey}` }
          : {}),
      },
      body: JSON.stringify(requestBody),
    });

    if (!res.ok) {
      throw new Error(`Cloud sync failed with HTTP ${res.status}`);
    }

    const data = (await res.json()) as {
      mergedNotes?: Note[];
      encryptedVault?: EncryptedCloudVaultEnvelope;
      cursor?: string;
      pushedCount?: number;
      pulledCount?: number;
    };

    let mergedNotes = data.mergedNotes ?? localNotes;
    if (data.encryptedVault && context?.cloudSubkeyBase64) {
      const decrypted = await decryptCloudVaultPayload<{ notes: Note[] }>(
        data.encryptedVault,
        context.cloudSubkeyBase64
      );
      mergedNotes = mergeNotesByHlc(localNotes, decrypted.notes ?? []).mergedNotes;
    }

    return {
      mergedNotes,
      newCursor: data.cursor ?? `cloud-cursor-${now}`,
      result: {
        targetId: this.id,
        syncedAt: now,
        pushedCount: data.pushedCount ?? localNotes.length,
        pulledCount: data.pulledCount ?? 0,
        mode: 'auto',
      },
    };
  }

  getEncryptedCloudBlobForTest(): EncryptedCloudVaultEnvelope | null {
    return this.inMemoryEncryptedBlob;
  }

  async manualOneTimeBackup(localNotes: Note[]): Promise<BackupSyncResult> {
    const synced = await this.syncDelta(localNotes);
    return {
      ...synced.result,
      mode: 'manual-onetime',
      snapshotPath: `${this.config.bucketOrFolder || '/AOKnotes-Backups'}/snapshot-${new Date(
        synced.result.syncedAt
      )
        .toISOString()
        .replace(/[:.]/g, '-')}.aok.json`,
    };
  }
}

export function createBackupProvider(config: BackupTargetConfig): BackupProvider {
  if (config.type === 'pc-local') {
    return new PersonalPcSyncProvider(config);
  }
  return new PluggableCloudBackupProvider(config);
}

export interface ExternalMarkdownFileInput {
  fileName: string;
  content: string;
  modifiedAtMs?: number;
}

export interface HybridMirrorReconcileResult {
  mergedNotes: Note[];
  pulledFromJsonCount: number;
  externalMarkdownUpdatesCount: number;
  externalMarkdownImportsCount: number;
  changed: boolean;
}

/**
 * Reconciles the local SQLite database with both `.aok.json` and `.md` files inside the `AOKnotes` vault folder.
 *
 * How external edits are handled:
 * 1. `.aok.json` files are merged with SQLite rows via `mergeNotesByHlc(sqliteNotes, jsonFileNotes)`.
 * 2. `.md` files in `AOKnotes/markdown/` are parsed (frontmatter + body):
 *    - If an existing note's `.md` file was edited outside the app (in Obsidian, VS Code, Markor, Drive, etc.),
 *      its content/title differs from the current note while its frontmatter HLC matches the last mirrored snapshot
 *      (or its filesystem `modifiedAtMs` is newer than `note.updatedAt`).
 *      -> The external edit is absorbed as a new version (preserving the prior text in `note.versions` via
 *         `recordNoteVersionAndCompact`), its HLC timestamp is advanced, and both SQLite & `.aok.json` are updated!
 *    - If a brand-new `.md` file (with or without frontmatter) is placed in the folder, it is imported as a new Note.
 */
export function reconcileSqliteWithMirroredFiles(params: {
  sqliteNotes: Note[];
  jsonFileNotes: Note[];
  markdownFiles?: ExternalMarkdownFileInput[];
  deviceId?: string;
  now?: number;
}): HybridMirrorReconcileResult {
  const now = params.now ?? Date.now();
  const deviceId = params.deviceId ?? 'mobile-local';

  // Step 1: Merge SQLite notes with lossless `.aok.json` files by HLC
  const { mergedNotes: afterJsonMerge, pulledCount: pulledFromJsonCount } = mergeNotesByHlc(
    params.sqliteNotes,
    params.jsonFileNotes
  );

  const noteMap = new Map<string, Note>();
  for (const n of afterJsonMerge) {
    noteMap.set(n.id, n);
  }

  let externalMarkdownUpdatesCount = 0;
  let externalMarkdownImportsCount = 0;

  // Step 2: Check `.md` files for external user edits or newly dropped Markdown files
  for (const mdFile of params.markdownFiles ?? []) {
    const parsed = parseNoteFromMarkdownArtifact(mdFile.content, mdFile.fileName);
    const existing = noteMap.get(parsed.id);

    if (existing) {
      // Never resurrect a permanently deleted tombstone or overwrite an encrypted Safe note from Markdown
      if (existing.status === 'deleted' || (existing.lock.inSafe && existing.lock.isEncryptedAtRest)) {
        continue;
      }

      const contentChanged = parsed.content !== existing.content;
      const titleChanged = Boolean(parsed.title && parsed.title !== existing.title);
      const tagsChanged =
        parsed.hasFrontmatter &&
        JSON.stringify(parsed.tags) !== JSON.stringify(existing.tags);

      if (!contentChanged && !titleChanged && !tagsChanged) {
        continue;
      }

      // Determine if the Markdown file was modified externally after (or based on) the current SQLite note:
      // - If frontmatterHlc equals existing.hlcTimestamp, the external editor modified the file that AOKnotes last wrote!
      // - Or if the file's mtime / frontmatterHlc is newer than existing.updatedAt / existing.hlcTimestamp.
      const isBasedOnCurrentSnapshot =
        parsed.frontmatterHlc !== undefined &&
        parsed.frontmatterHlc >= existing.hlcTimestamp;
      const isFileMtimeNewer =
        mdFile.modifiedAtMs !== undefined && mdFile.modifiedAtMs > existing.updatedAt;
      const isPlainOverride = !parsed.hasFrontmatter && isFileMtimeNewer;

      if (isBasedOnCurrentSnapshot || isFileMtimeNewer || isPlainOverride) {
        const editTime = Math.max(now, mdFile.modifiedAtMs ?? now, existing.updatedAt + 1);
        const nextVersions = contentChanged
          ? recordNoteVersionAndCompact(
              existing,
              existing.content,
              parsed.content,
              editTime,
              true
            )
          : existing.versions;

        const updatedNote: Note = {
          ...existing,
          title: parsed.title || existing.title,
          content: parsed.content,
          preview: parsed.content.slice(0, 140),
          tags: parsed.hasFrontmatter ? parsed.tags : existing.tags,
          updatedAt: editTime,
          hlcTimestamp: advanceHlcTimestamp(deviceId, existing.hlcTimestamp, editTime),
          versions: nextVersions,
        };
        noteMap.set(updatedNote.id, updatedNote);
        externalMarkdownUpdatesCount++;
      }
    } else {
      // Brand new Markdown file added to the AOKnotes folder outside the app!
      const importTime = mdFile.modifiedAtMs ?? parsed.updatedAt ?? now;
      const importedNote: Note = {
        id: parsed.id,
        title: parsed.title,
        content: parsed.content,
        preview: parsed.content.slice(0, 140),
        color: '#ffffff',
        pinned: false,
        tags: parsed.tags,
        status: 'active',
        createdAt: importTime,
        updatedAt: importTime,
        hlcTimestamp:
          parsed.frontmatterHlc || advanceHlcTimestamp(deviceId, undefined, importTime),
        deviceId,
        lock: {
          inSafe: false,
          isEncryptedAtRest: false,
        },
        versions: [],
      };
      noteMap.set(importedNote.id, importedNote);
      externalMarkdownImportsCount++;
    }
  }

  const finalNotes = Array.from(noteMap.values()).sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return b.updatedAt - a.updatedAt;
  });

  const changed =
    pulledFromJsonCount > 0 ||
    externalMarkdownUpdatesCount > 0 ||
    externalMarkdownImportsCount > 0 ||
    finalNotes.length !== params.sqliteNotes.length;

  return {
    mergedNotes: finalNotes,
    pulledFromJsonCount,
    externalMarkdownUpdatesCount,
    externalMarkdownImportsCount,
    changed,
  };
}
