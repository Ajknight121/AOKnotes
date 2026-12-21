import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BackupSyncResult,
  BackupTargetConfig,
  DeviceProfile,
  NOTE_PALETTE_COLORS,
  Note,
  NoteSearchResult,
  PersonalPcSyncProvider,
  SafeConfig,
  SyncVaultContext,
  VaultIdentity,
  VaultMismatchError,
  advanceHlcTimestamp,
  changeOrResetSafePin,
  createBackupProvider,
  createLocalDeviceProfile,
  createNewNote,
  createVaultIdentity,
  decryptSafeNoteForSession,
  deriveCloudSyncSubkey,
  encryptSafeNoteForStorage,
  exportRawMasterKey,
  formatMatchCountLabel,
  isSearchQueryActive,
  moveNoteToSafe,
  permanentlyDeleteNoteTombstone,
  processSnoozeAndTrashLifecycle,
  recordNoteVersionAndCompact,
  removeNoteFromSafe,
  restoreDeletedNote,
  searchNote,
  setupSafePin,
  snoozeDeleteNote,
  softDeleteNote,
  unlockSafeSessionWithBiometrics,
  unlockSafeSessionWithPin,
} from '@aoknotes/core';
import {
  Cloud,
  FileText,
  Laptop,
  Link2,
  Lock,
  Pin,
  Plus,
  Search,
  Settings,
  Shield,
  Sparkles,
  Timer,
  Trash2,
  X,
} from 'lucide-react';
import {
  DEFAULT_BACKUP_TARGETS,
  DEFAULT_SAFE_CONFIG,
  flushNotesOnAppExit,
  loadAllLocalNotes,
  loadMetaValue,
  loadOrCreateDeviceProfile,
  loadOrCreateVaultIdentity,
  saveAllLocalNotes,
  saveMetaValue,
} from './storage/db.js';
import { WebBiometricKeyringAdapter } from './security/webBiometrics.js';
import { VirtualizedNoteEditor } from './components/VirtualizedNoteEditor.js';
import { VersionHistoryDrawer } from './components/VersionHistoryDrawer.js';
import { SafeVaultView } from './components/SafeVaultView.js';
import { FirstTimePinModal } from './components/FirstTimePinModal.js';
import { SettingsModal } from './components/SettingsModal.js';
import { BackupAndSyncModal } from './components/BackupAndSyncModal.js';
import { DevicePairingModal } from './components/DevicePairingModal.js';
import { TrashAndSnoozeView } from './components/TrashAndSnoozeView.js';

type ActiveTab = 'notes' | 'safe' | 'trash';

export const App: React.FC = () => {
  const [notes, setNotes] = useState<Note[]>([]);
  const [safeConfig, setSafeConfig] = useState<SafeConfig>(DEFAULT_SAFE_CONFIG);
  const [backupTargets, setBackupTargets] = useState<BackupTargetConfig[]>(DEFAULT_BACKUP_TARGETS);
  const [deviceProfile, setDeviceProfile] = useState<DeviceProfile>(() =>
    createLocalDeviceProfile('web', 'Web Browser')
  );
  const [vaultIdentity, setVaultIdentity] = useState<VaultIdentity>(() =>
    createVaultIdentity(createLocalDeviceProfile('web', 'Web Browser'))
  );
  const [identityLoaded, setIdentityLoaded] = useState(false);
  const [cloudSubkeyBase64, setCloudSubkeyBase64] = useState<string | undefined>(undefined);
  const [vaultSyncAlert, setVaultSyncAlert] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<ActiveTab>('notes');
  const [searchQuery, setSearchQuery] = useState('');
  const [searchCaseSensitive, setSearchCaseSensitive] = useState(false);
  const [selectedTag, setSelectedTag] = useState<string | null>(null);

  // Quick Note Capture Bar State
  const [quickTitle, setQuickTitle] = useState('');
  const [quickContent, setQuickContent] = useState('');
  const [quickExpanded, setQuickExpanded] = useState(false);
  const [quickColor, setQuickColor] = useState(NOTE_PALETTE_COLORS[0]);

  // Active Modals & Drawers
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [historyNoteId, setHistoryNoteId] = useState<string | null>(null);
  const [showBackupModal, setShowBackupModal] = useState(false);
  const [showSettingsModal, setShowSettingsModal] = useState(false);
  const [pairingModalTab, setPairingModalTab] = useState<'pair' | 'join' | 'recovery' | null>(null);
  const [pendingFirstLockNote, setPendingFirstLockNote] = useState<Note | null>(null);
  const [showFirstPinModal, setShowFirstPinModal] = useState(false);

  // Unified Safe Session Key (Unlocked once per session to view all notes in Safe)
  const [safeSessionKey, setSafeSessionKey] = useState<CryptoKey | null>(null);
  const [decryptedSafeCache, setDecryptedSafeCache] = useState<Record<string, Note>>({});

  // Toast Notification
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const [pcAutoSyncOnline, setPcAutoSyncOnline] = useState(false);

  const biometricAdapter = useMemo(() => new WebBiometricKeyringAdapter(), []);
  const notesRef = useRef<Note[]>(notes);
  notesRef.current = notes;

  const notify = useCallback((message: string) => {
    setToastMsg(message);
  }, []);

  useEffect(() => {
    if (!toastMsg) return;
    const t = setTimeout(() => setToastMsg(null), 4000);
    return () => clearTimeout(t);
  }, [toastMsg]);

  // Initial Load from Local IndexedDB
  useEffect(() => {
    void (async () => {
      const loadedDevice = await loadOrCreateDeviceProfile();
      const [loadedNotes, loadedSafe, loadedTargets, loadedVault] = await Promise.all([
        loadAllLocalNotes(),
        loadMetaValue<SafeConfig>('safeConfig'),
        loadMetaValue<BackupTargetConfig[]>('backupTargets'),
        loadOrCreateVaultIdentity(loadedDevice),
      ]);
      setDeviceProfile(loadedDevice);
      setVaultIdentity(loadedVault);
      setNotes(loadedNotes);
      if (loadedSafe) setSafeConfig(loadedSafe);
      if (loadedTargets && loadedTargets.length > 0) setBackupTargets(loadedTargets);
      setIdentityLoaded(true);
    })();
  }, []);

  // Persist notes locally whenever they change
  const persistNotes = useCallback((nextNotes: Note[]) => {
    setNotes(nextNotes);
    notesRef.current = nextNotes;
    void saveAllLocalNotes(nextNotes);
  }, []);

  // Guarantee saving contents when leaving the app (visibilitychange / pagehide / beforeunload)
  useEffect(() => {
    const handleLeaveApp = () => {
      if (quickTitle.trim() || quickContent.trim()) {
        const autoSavedQuick = createNewNote({
          title: quickTitle.trim() || 'Quick Note',
          content: quickContent,
          color: quickColor,
        });
        const merged = [autoSavedQuick, ...notesRef.current];
        flushNotesOnAppExit(merged);
        setQuickTitle('');
        setQuickContent('');
      } else {
        flushNotesOnAppExit(notesRef.current);
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        handleLeaveApp();
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', handleLeaveApp);
    window.addEventListener('beforeunload', handleLeaveApp);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', handleLeaveApp);
      window.removeEventListener('beforeunload', handleLeaveApp);
    };
  }, [quickTitle, quickContent, quickColor]);

  const syncContext = useMemo<SyncVaultContext>(
    () => ({
      vaultId: vaultIdentity.vaultId,
      vaultName: vaultIdentity.vaultName,
      device: deviceProfile,
      safeKeyFingerprint: safeConfig.safeKeyFingerprint,
      cloudSubkeyBase64,
    }),
    [
      vaultIdentity.vaultId,
      vaultIdentity.vaultName,
      deviceProfile,
      safeConfig.safeKeyFingerprint,
      cloudSubkeyBase64,
    ]
  );

  const syncContextRef = useRef<SyncVaultContext>(syncContext);
  syncContextRef.current = syncContext;

  const updateVaultIdentity = useCallback((nextVault: VaultIdentity) => {
    setVaultIdentity(nextVault);
    void saveMetaValue('vaultIdentity', nextVault);
  }, []);

  // Snooze-Delete & Trash Watchdog (checks every 1s to bring back snooze-deleted notes automatically)
  useEffect(() => {
    const interval = setInterval(() => {
      const report = processSnoozeAndTrashLifecycle(
        notesRef.current,
        Date.now(),
        deviceProfile.deviceId
      );
      if (report.changed) {
        persistNotes(report.notes);
        if (report.restoredFromSnooze.length > 0) {
          const titles = report.restoredFromSnooze
            .map((n) => n.title || 'Untitled Note')
            .join(', ');
          notify(`⏰ Snooze finished! Restored back to Notes: ${titles}`);
        }
      }
    }, 1000);
    return () => clearInterval(interval);
  }, [persistNotes, notify, deviceProfile.deviceId]);

  // Automatic Background Sync + Live SSE Trigger with Personal PC while PC Daemon is running
  useEffect(() => {
    if (!identityLoaded) return;
    const pcTarget = backupTargets.find((t) => t.type === 'pc-local');
    if (!pcTarget || !pcTarget.autoSyncWhenAvailable) {
      setPcAutoSyncOnline(false);
      return;
    }

    let cancelled = false;
    const provider = createBackupProvider(pcTarget);

    const pollAutoSync = async () => {
      const status = await provider.testConnection();
      if (cancelled) return;
      setPcAutoSyncOnline(status.online);
      if (!status.online) return;

      try {
        const outcome = await provider.syncDelta(
          notesRef.current,
          pcTarget.lastSyncCursor,
          syncContextRef.current
        );
        if (cancelled) return;

        if (outcome.vaultMeta) {
          updateVaultIdentity(outcome.vaultMeta);
          if (
            outcome.vaultMeta.safeKeyFingerprint &&
            syncContextRef.current.safeKeyFingerprint &&
            outcome.vaultMeta.safeKeyFingerprint !== syncContextRef.current.safeKeyFingerprint
          ) {
            setVaultSyncAlert(
              'Safe key mismatch detected with Personal PC. Open Device Pairing to merge or link your Safe key.'
            );
          } else {
            setVaultSyncAlert(null);
          }
        } else {
          setVaultSyncAlert(null);
        }

        if (outcome.result.pulledCount > 0) {
          persistNotes(outcome.mergedNotes);
        }
      } catch (err) {
        if (!cancelled && err instanceof VaultMismatchError) {
          setVaultSyncAlert(
            `Personal PC holds a different vault (${err.daemonVaultId}). Pair this browser or enter your Recovery Key to join it.`
          );
        }
      }
    };

    void pollAutoSync();
    const timer = setInterval(pollAutoSync, 12_000);

    // Subscribe to PC Daemon SSE for near-instant cross-device updates
    let eventSource: EventSource | null = null;
    if (typeof EventSource !== 'undefined') {
      try {
        const sseUrl = `${pcTarget.endpointUrl.replace(/\/+$/, '')}/api/events`;
        eventSource = new EventSource(sseUrl);
        eventSource.addEventListener('vault-synced', (evt) => {
          try {
            const payload = JSON.parse((evt as MessageEvent).data) as { deviceId?: string };
            if (payload.deviceId && payload.deviceId === deviceProfile.deviceId) {
              return;
            }
          } catch {
            // trigger sync anyway
          }
          void pollAutoSync();
        });
      } catch {
        // fallback cleanly to 12s interval polling
      }
    }

    return () => {
      cancelled = true;
      clearInterval(timer);
      eventSource?.close();
    };
  }, [identityLoaded, backupTargets, persistNotes, updateVaultIdentity, deviceProfile.deviceId]);

  // Decrypt all Safe notes in memory & derive Cloud E2EE subkey whenever `safeSessionKey` is unlocked
  useEffect(() => {
    if (!safeSessionKey) {
      setDecryptedSafeCache({});
      setCloudSubkeyBase64(undefined);
      return;
    }

    let active = true;
    void (async () => {
      try {
        const rawKey = await exportRawMasterKey(safeSessionKey);
        if (active) {
          setCloudSubkeyBase64(deriveCloudSyncSubkey(rawKey));
        }
      } catch {
        // ignore subkey derivation failure
      }

      const cache: Record<string, Note> = {};
      for (const n of notes) {
        if (n.lock.inSafe && n.status === 'active') {
          try {
            cache[n.id] = await decryptSafeNoteForSession(n, safeSessionKey);
          } catch {
            cache[n.id] = n;
          }
        }
      }
      if (active) {
        setDecryptedSafeCache(cache);
      }
    })();

    return () => {
      active = false;
    };
  }, [safeSessionKey, notes]);

  const handleCreateQuickNote = async (inSafe = false) => {
    if (!quickTitle.trim() && !quickContent.trim() && !inSafe) {
      setQuickExpanded(false);
      return;
    }

    let newNote = createNewNote({
      title: quickTitle.trim(),
      content: quickContent,
      color: quickColor,
      inSafe,
      deviceId: deviceProfile.deviceId,
    });

    if (inSafe && safeSessionKey) {
      newNote = await encryptSafeNoteForStorage(newNote, safeSessionKey);
    }

    const next = [newNote, ...notesRef.current];
    persistNotes(next);
    setQuickTitle('');
    setQuickContent('');
    setQuickColor(NOTE_PALETTE_COLORS[0]);
    setQuickExpanded(false);

    if (inSafe) {
      setEditingNoteId(newNote.id);
    }
  };

  const handleUpdateNote = useCallback(
    (
      noteId: string,
      updates: {
        title?: string;
        content?: string;
        color?: string;
        pinned?: boolean;
        tags?: string[];
      },
      options?: { forceVersionCheckpoint?: boolean }
    ) => {
      void (async () => {
        const currentList = notesRef.current;
        const idx = currentList.findIndex((n) => n.id === noteId);
        if (idx === -1) return;

        const existing = currentList[idx];
        const plainExisting =
          existing.lock.inSafe && decryptedSafeCache[noteId]
            ? decryptedSafeCache[noteId]
            : existing;

        const now = Date.now();
        const nextTitle = updates.title ?? plainExisting.title;
        const nextPlainContent = updates.content ?? plainExisting.content;

        const nextVersions =
          updates.content !== undefined && updates.content !== plainExisting.content
            ? recordNoteVersionAndCompact(
                plainExisting,
                plainExisting.content,
                nextPlainContent,
                now,
                options?.forceVersionCheckpoint ?? false
              )
            : plainExisting.versions;

        let updatedNote: Note = {
          ...plainExisting,
          title: nextTitle,
          content: nextPlainContent,
          preview: existing.lock.inSafe
            ? '🔒 Protected in Safe'
            : nextPlainContent.slice(0, 140),
          color: updates.color ?? existing.color,
          pinned: updates.pinned ?? existing.pinned,
          tags: updates.tags ?? existing.tags,
          updatedAt: now,
          hlcTimestamp: advanceHlcTimestamp(deviceProfile.deviceId, existing.hlcTimestamp, now),
          versions: nextVersions,
        };

        if (existing.lock.inSafe && safeSessionKey) {
          setDecryptedSafeCache((prev) => ({ ...prev, [noteId]: updatedNote }));
          updatedNote = await encryptSafeNoteForStorage(updatedNote, safeSessionKey);
        }

        const nextList = currentList.slice();
        nextList[idx] = updatedNote;
        persistNotes(nextList);
      })();
    },
    [decryptedSafeCache, persistNotes, safeSessionKey, deviceProfile.deviceId]
  );

  // Move note to/from Safe (with First-Time PIN prompt if Safe isn't configured yet!)
  const handleToggleSafeLock = async (note: Note) => {
    if (!safeConfig.isConfigured) {
      setPendingFirstLockNote(note);
      setShowFirstPinModal(true);
      return;
    }

    if (note.lock.inSafe) {
      if (!safeSessionKey) {
        notify('Please unlock the Safe first.');
        setActiveTab('safe');
        return;
      }
      const unlockedNote = await removeNoteFromSafe(note, safeSessionKey, deviceProfile.deviceId);
      const next = notesRef.current.map((n) => (n.id === note.id ? unlockedNote : n));
      persistNotes(next);
      notify(`Moved "${unlockedNote.title || 'Note'}" out of Safe to main board.`);
      return;
    }

    // Moving an active note INTO the Safe
    if (!safeSessionKey) {
      setPendingFirstLockNote(note);
      setEditingNoteId(null);
      setActiveTab('safe');
      notify('Enter your Safe PIN once to move this note into the Safe.');
      return;
    }

    const encrypted = await moveNoteToSafe(note, safeSessionKey, deviceProfile.deviceId);
    const next = notesRef.current.map((n) => (n.id === note.id ? encrypted : n));
    persistNotes(next);
    setEditingNoteId(null);
    notify(`🔒 Moved "${note.title || 'Note'}" to your Safe!`);
  };

  const handleFirstTimePinSetup = async (newPin: string, enableBiometrics: boolean) => {
    const { config, sessionMasterKey } = await setupSafePin(newPin, {
      enableBiometrics,
      biometricAdapter,
    });
    setSafeConfig(config);
    await saveMetaValue('safeConfig', config);
    if (config.safeKeyFingerprint) {
      updateVaultIdentity({ ...vaultIdentity, safeKeyFingerprint: config.safeKeyFingerprint });
    }
    setSafeSessionKey(sessionMasterKey);
    setShowFirstPinModal(false);

    if (pendingFirstLockNote) {
      const encrypted = await moveNoteToSafe(
        pendingFirstLockNote,
        sessionMasterKey,
        deviceProfile.deviceId
      );
      const next = notesRef.current.map((n) =>
        n.id === pendingFirstLockNote.id ? encrypted : n
      );
      persistNotes(next);
      setPendingFirstLockNote(null);
      setEditingNoteId(null);
      setActiveTab('safe');
      notify('Safe PIN created and note locked in your Safe!');
    } else {
      notify('Safe PIN created! Your Safe is now unlocked for this session.');
    }
  };

  const handleUnlockSafeWithPin = async (pin: string) => {
    const { sessionMasterKey } = await unlockSafeSessionWithPin(pin, safeConfig);
    setSafeSessionKey(sessionMasterKey);

    if (pendingFirstLockNote) {
      const encrypted = await moveNoteToSafe(
        pendingFirstLockNote,
        sessionMasterKey,
        deviceProfile.deviceId
      );
      const next = notesRef.current.map((n) =>
        n.id === pendingFirstLockNote.id ? encrypted : n
      );
      persistNotes(next);
      setPendingFirstLockNote(null);
      notify('Note moved into your Safe!');
    } else {
      notify('Safe unlocked for this session.');
    }
  };

  const handleUnlockSafeWithBiometrics = async () => {
    const { sessionMasterKey } = await unlockSafeSessionWithBiometrics(
      safeConfig,
      biometricAdapter
    );
    setSafeSessionKey(sessionMasterKey);
    notify('Safe unlocked with biometrics!');
  };

  const handleChangeOrResetPinInSettings = async (params: {
    currentPin?: string;
    newPin: string;
    enableBiometrics: boolean;
    forceResetVault: boolean;
  }) => {
    const { config, sessionMasterKey } = await changeOrResetSafePin(
      params.newPin,
      safeConfig,
      {
        currentPin: params.currentPin,
        unlockedSessionMasterKey: safeSessionKey ?? undefined,
        forceResetVault: params.forceResetVault,
        enableBiometrics: params.enableBiometrics,
        biometricAdapter,
      }
    );
    setSafeConfig(config);
    await saveMetaValue('safeConfig', config);
    if (config.safeKeyFingerprint) {
      updateVaultIdentity({ ...vaultIdentity, safeKeyFingerprint: config.safeKeyFingerprint });
    }
    setSafeSessionKey(sessionMasterKey);
    notify('Safe PIN updated in Settings.');
  };

  const handleSoftDelete = (note: Note) => {
    const trashed = softDeleteNote(note, Date.now(), deviceProfile.deviceId);
    persistNotes(notesRef.current.map((n) => (n.id === note.id ? trashed : n)));
    notify(`Moved "${note.title || 'Note'}" to Recently Deleted.`);
  };

  const handleSnoozeDelete = (note: Note, snoozeUntil: number) => {
    const snoozed = snoozeDeleteNote(note, snoozeUntil, Date.now(), deviceProfile.deviceId);
    persistNotes(notesRef.current.map((n) => (n.id === note.id ? snoozed : n)));
    const seconds = Math.round((snoozeUntil - Date.now()) / 1000);
    notify(
      `⏰ Snooze-deleted "${note.title || 'Note'}"! It will automatically return in ${
        seconds < 90 ? `${seconds}s` : `${Math.round(seconds / 60)}m`
      }.`
    );
  };

  const handleRestoreNote = (note: Note) => {
    const restored = restoreDeletedNote(note, Date.now(), deviceProfile.deviceId);
    persistNotes(notesRef.current.map((n) => (n.id === note.id ? restored : n)));
    notify(`Restored "${note.title || 'Note'}".`);
  };

  const handlePermanentDelete = (noteId: string) => {
    const now = Date.now();
    persistNotes(
      notesRef.current.map((n) =>
        n.id === noteId ? permanentlyDeleteNoteTombstone(n, deviceProfile.deviceId, now) : n
      )
    );
    notify('Note permanently deleted (tombstone synced across paired devices).');
  };

  const handleEmptyTrash = () => {
    const now = Date.now();
    persistNotes(
      notesRef.current.map((n) =>
        n.status === 'trashed' ? permanentlyDeleteNoteTombstone(n, deviceProfile.deviceId, now) : n
      )
    );
    notify('Emptied Recently Deleted.');
  };

  const handleCompletePairingJoin = async (params: {
    nextVaultIdentity: VaultIdentity;
    nextSafeConfig?: SafeConfig;
    nextSessionMasterKey?: CryptoKey;
    nextNotes?: Note[];
    pcEndpointUrl?: string;
    lanPairingToken?: string;
  }) => {
    updateVaultIdentity(params.nextVaultIdentity);

    if (params.nextSafeConfig) {
      setSafeConfig(params.nextSafeConfig);
      await saveMetaValue('safeConfig', params.nextSafeConfig);
    }
    if (params.nextSessionMasterKey) {
      setSafeSessionKey(params.nextSessionMasterKey);
    }

    const workingNotes = params.nextNotes ?? notesRef.current;
    if (params.nextNotes) {
      persistNotes(params.nextNotes);
    }

    let nextTargets = backupTargets;
    if (params.pcEndpointUrl || params.lanPairingToken !== undefined) {
      nextTargets = backupTargets.map((t) =>
        t.type === 'pc-local'
          ? {
              ...t,
              endpointUrl: params.pcEndpointUrl ?? t.endpointUrl,
              pairingTokenOrApiKey:
                params.lanPairingToken !== undefined
                  ? params.lanPairingToken
                  : t.pairingTokenOrApiKey,
            }
          : t
      );
      setBackupTargets(nextTargets);
      await saveMetaValue('backupTargets', nextTargets);
    }

    setVaultSyncAlert(null);

    // Immediately sync with Personal PC under the newly paired vault identity
    const pcTarget = nextTargets.find((t) => t.type === 'pc-local');
    if (pcTarget) {
      try {
        const provider = createBackupProvider(pcTarget);
        const outcome = await provider.syncDelta(workingNotes, undefined, {
          vaultId: params.nextVaultIdentity.vaultId,
          vaultName: params.nextVaultIdentity.vaultName,
          device: deviceProfile,
          safeKeyFingerprint:
            params.nextSafeConfig?.safeKeyFingerprint ??
            params.nextVaultIdentity.safeKeyFingerprint,
        });
        persistNotes(outcome.mergedNotes);
        if (outcome.vaultMeta) {
          updateVaultIdentity(outcome.vaultMeta);
        }
        notify(
          `Paired with Vault ${params.nextVaultIdentity.vaultId}! Synced ${outcome.result.pulledCount} note(s).`
        );
        return;
      } catch {
        // Pairing succeeded offline (e.g. Recovery Key); sync will run when PC Daemon is online
      }
    }

    notify(`Linked to Vault ${params.nextVaultIdentity.vaultId} with your local Safe PIN!`);
  };

  const handleShareToDesktop = async (note: Note, format: 'md' | 'txt' | 'json') => {
    const pcTarget = backupTargets.find((t) => t.type === 'pc-local') ?? DEFAULT_BACKUP_TARGETS[0];
    const provider = new PersonalPcSyncProvider(pcTarget);
    try {
      const res = await provider.shareNoteToDesktop(note, format);
      notify(`Shared "${res.fileName}" directly to Personal PC (${res.savedPath})`);
    } catch {
      notify(
        'Personal PC daemon is offline — start `pnpm dev:daemon` to receive direct desktop shares.'
      );
    }
  };

  // Filtered Views
  const allTags = useMemo(() => {
    const set = new Set<string>();
    for (const n of notes) {
      if (n.status === 'active' && !n.lock.inSafe) {
        for (const t of n.tags) set.add(t);
      }
    }
    return Array.from(set);
  }, [notes]);

  const searchActive = isSearchQueryActive(searchQuery);

  const safeNotesForView = useMemo(() => {
    return notes
      .filter((n) => n.status === 'active' && n.lock.inSafe)
      .map((n) => decryptedSafeCache[n.id] ?? n);
  }, [notes, decryptedSafeCache]);

  const boardSearchResults = useMemo(() => {
    const map = new Map<string, NoteSearchResult>();
    if (!searchActive) return map;
    for (const n of notes) {
      if (n.status !== 'active' || n.lock.inSafe) continue;
      if (selectedTag && !n.tags.includes(selectedTag)) continue;
      const result = searchNote(n, searchQuery, {
        caseSensitive: searchCaseSensitive,
        previewMaxLength: 200,
        previewContextBefore: 50,
      });
      if (result) {
        map.set(n.id, result);
      }
    }
    return map;
  }, [notes, searchActive, searchQuery, searchCaseSensitive, selectedTag]);

  const safeSearchResults = useMemo(() => {
    const map = new Map<string, NoteSearchResult>();
    if (!searchActive || !safeSessionKey) return map;
    for (const n of safeNotesForView) {
      const result = searchNote(n, searchQuery, {
        caseSensitive: searchCaseSensitive,
        previewMaxLength: 200,
        previewContextBefore: 50,
      });
      if (result) {
        map.set(n.id, result);
      }
    }
    return map;
  }, [safeNotesForView, safeSessionKey, searchActive, searchQuery, searchCaseSensitive]);

  const activeBoardNotes = useMemo(() => {
    return notes.filter((n) => {
      if (n.status !== 'active' || n.lock.inSafe) return false;
      if (selectedTag && !n.tags.includes(selectedTag)) return false;
      if (searchActive) {
        return boardSearchResults.has(n.id);
      }
      return true;
    });
  }, [notes, selectedTag, searchActive, boardSearchResults]);

  const totalBoardMatchesCount = useMemo(() => {
    let total = 0;
    for (const r of boardSearchResults.values()) {
      total += r.totalMatches;
    }
    return total;
  }, [boardSearchResults]);

  const pinnedNotes = useMemo(
    () => activeBoardNotes.filter((n) => n.pinned),
    [activeBoardNotes]
  );
  const unpinnedNotes = useMemo(
    () => activeBoardNotes.filter((n) => !n.pinned),
    [activeBoardNotes]
  );

  const snoozedNotes = useMemo(
    () => notes.filter((n) => n.status === 'snooze_deleted'),
    [notes]
  );
  const trashedNotes = useMemo(
    () => notes.filter((n) => n.status === 'trashed'),
    [notes]
  );

  const activeEditingNote = useMemo(() => {
    if (!editingNoteId) return null;
    const raw = notes.find((n) => n.id === editingNoteId);
    if (!raw) return null;
    if (raw.lock.inSafe && decryptedSafeCache[raw.id]) {
      return decryptedSafeCache[raw.id];
    }
    return raw;
  }, [editingNoteId, notes, decryptedSafeCache]);

  const activeHistoryNote = useMemo(() => {
    if (!historyNoteId) return null;
    const raw = notes.find((n) => n.id === historyNoteId);
    if (!raw) return null;
    if (raw.lock.inSafe && decryptedSafeCache[raw.id]) {
      return decryptedSafeCache[raw.id];
    }
    return raw;
  }, [historyNoteId, notes, decryptedSafeCache]);

  const visibleNotes = useMemo(
    () => notes.filter((n) => n.status !== 'deleted'),
    [notes]
  );

  const totalCharsAcrossAllNotes = useMemo(
    () => visibleNotes.reduce((sum, n) => sum + n.content.length, 0),
    [visibleNotes]
  );

  return (
    <div className="app-shell">
      {/* Top Navigation Header */}
      <header className="top-navbar">
        <div className="brand-area">
          <div className="brand-logo">
            <FileText size={22} />
          </div>
          <div>
            <h1>AOKnotes</h1>
            <span className="brand-subtitle">Local-First • Unlimited Size • Safe Vault</span>
          </div>
        </div>

        <div className="search-bar">
          <Search size={17} />
          <input
            type="text"
            placeholder="Search exact text in notes (including spaces)..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
          <button
            type="button"
            className={`case-toggle-btn ${searchCaseSensitive ? 'active' : ''}`}
            title="Match exact letter case"
            onClick={() => setSearchCaseSensitive((v) => !v)}
          >
            Aa
          </button>
          {searchQuery.length > 0 && (
            <button
              type="button"
              className="search-clear-btn"
              title="Clear search"
              onClick={() => setSearchQuery('')}
            >
              <X size={15} />
            </button>
          )}
        </div>

        <div className="top-actions">
          <button
            type="button"
            className={`pc-sync-status-btn ${pcAutoSyncOnline ? 'online' : ''}`}
            onClick={() => setShowBackupModal(true)}
            title="Configure Personal PC Sync & Optional Cloud Backup"
          >
            <Laptop size={16} />
            <span>{pcAutoSyncOnline ? 'PC Auto-Sync Active' : 'Backup & PC Sync'}</span>
            <Cloud size={15} />
          </button>

          <button
            type="button"
            className="icon-btn"
            onClick={() => setPairingModalTab('pair')}
            title="Pair Another Device (QR / Code) or View Recovery Key"
          >
            <Link2 size={19} />
          </button>

          <button
            type="button"
            className="icon-btn"
            onClick={() => setShowSettingsModal(true)}
            title="Settings & Safe PIN Reset"
          >
            <Settings size={20} />
          </button>
        </div>
      </header>

      {vaultSyncAlert && (
        <div className="vault-alert-strip">
          <span>⚠️ {vaultSyncAlert}</span>
          <button
            type="button"
            className="btn-primary btn-xs"
            onClick={() => setPairingModalTab('join')}
          >
            Open Device Pairing
          </button>
        </div>
      )}

      <div className="main-workspace">
        {/* Left Navigation Sidebar */}
        <aside className="sidebar-nav">
          <button
            type="button"
            className={`nav-item ${activeTab === 'notes' && !selectedTag ? 'active' : ''}`}
            onClick={() => {
              setActiveTab('notes');
              setSelectedTag(null);
            }}
          >
            <FileText size={18} />
            <span>Notes</span>
            <span className="nav-count">
              {notes.filter((n) => n.status === 'active' && !n.lock.inSafe).length}
            </span>
          </button>

          <button
            type="button"
            className={`nav-item ${activeTab === 'safe' ? 'active safe-nav' : ''}`}
            onClick={() => setActiveTab('safe')}
          >
            <Shield size={18} />
            <span>Safe (Locked)</span>
            <span className="nav-count">
              {notes.filter((n) => n.status === 'active' && n.lock.inSafe).length}
            </span>
          </button>

          <button
            type="button"
            className={`nav-item ${activeTab === 'trash' ? 'active' : ''}`}
            onClick={() => setActiveTab('trash')}
          >
            <Trash2 size={18} />
            <span>Trash & Snoozed</span>
            <span className="nav-count">{snoozedNotes.length + trashedNotes.length}</span>
          </button>

          {allTags.length > 0 && (
            <div className="sidebar-tags-section">
              <div className="sidebar-section-label">TAGS</div>
              {allTags.map((tag) => (
                <button
                  key={tag}
                  type="button"
                  className={`nav-item tag-nav ${
                    activeTab === 'notes' && selectedTag === tag ? 'active' : ''
                  }`}
                  onClick={() => {
                    setActiveTab('notes');
                    setSelectedTag(tag === selectedTag ? null : tag);
                  }}
                >
                  <span>#{tag}</span>
                </button>
              ))}
            </div>
          )}
        </aside>

        {/* Center Content Area */}
        <main className="content-board">
          {activeTab === 'notes' && (
            <>
              {/* Google Keep Style Quick Capture Bar */}
              <div
                className="quick-capture-card"
                style={{ backgroundColor: quickColor }}
              >
                {quickExpanded && (
                  <input
                    type="text"
                    className="quick-title-input"
                    placeholder="Title"
                    value={quickTitle}
                    onChange={(e) => setQuickTitle(e.target.value)}
                  />
                )}
                <textarea
                  className="quick-body-input"
                  rows={quickExpanded ? 3 : 1}
                  placeholder="Take a local note... (Unlimited length, auto-saves on exit)"
                  value={quickContent}
                  onFocus={() => setQuickExpanded(true)}
                  onChange={(e) => setQuickContent(e.target.value)}
                />
                {quickExpanded && (
                  <div className="quick-capture-footer">
                    <div className="color-picker-row">
                      {NOTE_PALETTE_COLORS.map((c) => (
                        <button
                          key={c}
                          type="button"
                          className={`color-dot ${quickColor === c ? 'selected' : ''}`}
                          style={{ backgroundColor: c }}
                          onClick={() => setQuickColor(c)}
                        />
                      ))}
                    </div>
                    <div className="quick-actions">
                      <button
                        type="button"
                        className="btn-primary btn-sm"
                        onClick={() => void handleCreateQuickNote(false)}
                      >
                        <Plus size={14} /> Add Note
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {searchActive && (
                <div className="search-results-summary">
                  <span>
                    Exact search for <code>{searchQuery}</code>:{' '}
                    <strong>
                      {activeBoardNotes.length}{' '}
                      {activeBoardNotes.length === 1 ? 'note' : 'notes'}
                    </strong>{' '}
                    ({formatMatchCountLabel(totalBoardMatchesCount)})
                  </span>
                  <button
                    type="button"
                    className="text-link-btn"
                    onClick={() => setSearchQuery('')}
                  >
                    Clear search
                  </button>
                </div>
              )}

              {/* Pinned Notes Section */}
              {pinnedNotes.length > 0 && (
                <section className="board-group">
                  <h3 className="group-label">PINNED</h3>
                  <div className="notes-grid">
                    {pinnedNotes.map((note) => (
                      <NoteCard
                        key={note.id}
                        note={note}
                        searchResult={boardSearchResults.get(note.id)}
                        onSelect={() => setEditingNoteId(note.id)}
                        onTogglePin={() =>
                          handleUpdateNote(note.id, { pinned: !note.pinned })
                        }
                        onMoveToSafe={() => void handleToggleSafeLock(note)}
                        onSnooze15s={() =>
                          handleSnoozeDelete(note, Date.now() + 15_000)
                        }
                      />
                    ))}
                  </div>
                </section>
              )}

              {/* Other Active Notes Section */}
              <section className="board-group">
                {pinnedNotes.length > 0 && unpinnedNotes.length > 0 && (
                  <h3 className="group-label">OTHERS</h3>
                )}
                {activeBoardNotes.length === 0 ? (
                  <div className="empty-board-state">
                    <Sparkles size={32} />
                    <h3>No notes match your view</h3>
                    <p>
                      {searchActive
                        ? `No notes contain the exact text "${searchQuery}".`
                        : 'Create a note above or check your Safe and Snoozed tabs.'}
                    </p>
                  </div>
                ) : (
                  <div className="notes-grid">
                    {unpinnedNotes.map((note) => (
                      <NoteCard
                        key={note.id}
                        note={note}
                        searchResult={boardSearchResults.get(note.id)}
                        onSelect={() => setEditingNoteId(note.id)}
                        onTogglePin={() =>
                          handleUpdateNote(note.id, { pinned: !note.pinned })
                        }
                        onMoveToSafe={() => void handleToggleSafeLock(note)}
                        onSnooze15s={() =>
                          handleSnoozeDelete(note, Date.now() + 15_000)
                        }
                      />
                    ))}
                  </div>
                )}
              </section>
            </>
          )}

          {activeTab === 'safe' && (
            <SafeVaultView
              safeConfig={safeConfig}
              isSafeUnlocked={safeSessionKey !== null}
              safeNotes={safeNotesForView}
              searchQuery={searchQuery}
              searchResults={safeSearchResults}
              onUnlockWithPin={handleUnlockSafeWithPin}
              onUnlockWithBiometrics={handleUnlockSafeWithBiometrics}
              onLockSafeSession={() => {
                setSafeSessionKey(null);
                notify('Safe locked.');
              }}
              onOpenSetupSafeModal={() => setShowFirstPinModal(true)}
              onSelectNote={(n) => setEditingNoteId(n.id)}
              onCreateNoteInSafe={() => void handleCreateQuickNote(true)}
              onRemoveFromSafe={(n) => void handleToggleSafeLock(n)}
              onOpenSettingsPinReset={() => setShowSettingsModal(true)}
            />
          )}

          {activeTab === 'trash' && (
            <TrashAndSnoozeView
              snoozedNotes={snoozedNotes}
              trashedNotes={trashedNotes}
              onRestoreNote={handleRestoreNote}
              onPermanentDelete={handlePermanentDelete}
              onEmptyTrash={handleEmptyTrash}
            />
          )}
        </main>
      </div>

      {/* Virtualized Unlimited-Length Note Editor Modal */}
      {activeEditingNote && (
        <VirtualizedNoteEditor
          note={activeEditingNote}
          initialSearchQuery={searchQuery}
          initialSearchCaseSensitive={searchCaseSensitive}
          onUpdateNote={handleUpdateNote}
          onClose={() => setEditingNoteId(null)}
          onOpenVersionHistory={() => setHistoryNoteId(activeEditingNote.id)}
          onToggleSafeLock={(n) => void handleToggleSafeLock(n)}
          onSoftDelete={handleSoftDelete}
          onSnoozeDelete={handleSnoozeDelete}
          onShareToDesktop={handleShareToDesktop}
          notify={notify}
        />
      )}

      {/* Space-Saving Delta Version History Drawer */}
      {activeHistoryNote && (
        <VersionHistoryDrawer
          note={activeHistoryNote}
          onRestoreVersion={(noteId, restoredContent) => {
            handleUpdateNote(
              noteId,
              { content: restoredContent },
              { forceVersionCheckpoint: true }
            );
            notify('Restored note to selected historical version!');
          }}
          onClose={() => setHistoryNoteId(null)}
        />
      )}

      {/* First-Time Safe PIN Setup Modal (Triggered when locking a page for the first time) */}
      {showFirstPinModal && (
        <FirstTimePinModal
          noteTitle={pendingFirstLockNote?.title}
          onConfirmSetup={handleFirstTimePinSetup}
          onCancel={() => {
            setShowFirstPinModal(false);
            setPendingFirstLockNote(null);
          }}
        />
      )}

      {/* Backup & PC Sync Modal */}
      {showBackupModal && (
        <BackupAndSyncModal
          targets={backupTargets}
          notes={notes}
          vaultIdentity={vaultIdentity}
          syncContext={syncContext}
          onOpenPairingModal={(tab = 'pair') => {
            setShowBackupModal(false);
            setPairingModalTab(tab);
          }}
          onUpdateTargets={(next) => {
            setBackupTargets(next);
            void saveMetaValue('backupTargets', next);
          }}
          onApplySyncedNotes={(mergedNotes: Note[], res: BackupSyncResult) => {
            persistNotes(mergedNotes);
            if (res.vaultMeta) {
              updateVaultIdentity(res.vaultMeta);
            }
          }}
          onClose={() => setShowBackupModal(false)}
          notify={notify}
        />
      )}

      {/* Vault Identity & Device Pairing Modal */}
      {pairingModalTab && (
        <DevicePairingModal
          vaultIdentity={vaultIdentity}
          deviceProfile={deviceProfile}
          pcTarget={backupTargets.find((t) => t.type === 'pc-local') ?? DEFAULT_BACKUP_TARGETS[0]}
          safeConfig={safeConfig}
          safeSessionKey={safeSessionKey}
          notes={notes}
          biometricAdapter={biometricAdapter}
          initialTab={pairingModalTab}
          onCompletePairingJoin={handleCompletePairingJoin}
          onClose={() => setPairingModalTab(null)}
          notify={notify}
        />
      )}

      {/* Settings & Safe PIN Reset Modal */}
      {showSettingsModal && (
        <SettingsModal
          safeConfig={safeConfig}
          vaultIdentity={vaultIdentity}
          isSafeUnlocked={safeSessionKey !== null}
          totalNotesCount={visibleNotes.length}
          totalCharsAcrossAllNotes={totalCharsAcrossAllNotes}
          onOpenPairingModal={(tab = 'pair') => {
            setShowSettingsModal(false);
            setPairingModalTab(tab);
          }}
          onChangeOrResetPin={handleChangeOrResetPinInSettings}
          onClose={() => setShowSettingsModal(false)}
        />
      )}

      {/* Toast Notification */}
      {toastMsg && <div className="toast-notification">{toastMsg}</div>}
    </div>
  );
};

interface NoteCardProps {
  note: Note;
  searchResult?: NoteSearchResult;
  onSelect: () => void;
  onTogglePin: () => void;
  onMoveToSafe: () => void;
  onSnooze15s: () => void;
}

const NoteCard: React.FC<NoteCardProps> = ({
  note,
  searchResult,
  onSelect,
  onTogglePin,
  onMoveToSafe,
  onSnooze15s,
}) => {
  return (
    <div
      className="note-card"
      style={{ backgroundColor: note.color || '#ffffff' }}
      onClick={onSelect}
    >
      <div className="note-card-header">
        <h4>
          {searchResult && note.title
            ? searchResult.titleSegments.map((seg, idx) =>
                seg.isMatch ? (
                  <mark key={idx} className="search-highlight">
                    {seg.text}
                  </mark>
                ) : (
                  <React.Fragment key={idx}>{seg.text}</React.Fragment>
                )
              )
            : note.title || 'Untitled'}
        </h4>
        <button
          type="button"
          className={`icon-btn pin-btn ${note.pinned ? 'active' : ''}`}
          onClick={(e) => {
            e.stopPropagation();
            onTogglePin();
          }}
          title={note.pinned ? 'Unpin' : 'Pin'}
        >
          <Pin size={15} />
        </button>
      </div>

      {searchResult && (
        <div className="match-count-badge">
          {formatMatchCountLabel(searchResult.totalMatches)}
        </div>
      )}

      {note.restoredFromSnoozeAt && (
        <div className="restored-snooze-pill">
          <Timer size={11} /> Restored from Snooze Delete
        </div>
      )}

      <p className="note-card-preview">
        {searchResult ? (
          <>
            {searchResult.previewHasLeadingEllipsis ? '…' : null}
            {searchResult.previewSegments.length > 0
              ? searchResult.previewSegments.map((seg, idx) =>
                  seg.isMatch ? (
                    <mark key={idx} className="search-highlight">
                      {seg.text}
                    </mark>
                  ) : (
                    <React.Fragment key={idx}>{seg.text}</React.Fragment>
                  )
                )
              : 'Empty note...'}
            {searchResult.previewHasTrailingEllipsis ? '…' : null}
          </>
        ) : (
          note.content.slice(0, 220) || 'Empty note...'
        )}
      </p>

      {note.tags.length > 0 && (
        <div className="card-tags">
          {note.tags.map((t) => (
            <span key={t} className="tag-pill-sm">
              #{t}
            </span>
          ))}
        </div>
      )}

      <div className="note-card-footer" onClick={(e) => e.stopPropagation()}>
        <span className="char-count-meta">
          {note.content.length.toLocaleString()} chars • {note.versions.length} versions
        </span>
        <div className="card-quick-btns">
          <button
            type="button"
            className="icon-btn-sm"
            title="Lock & Move to Safe"
            onClick={onMoveToSafe}
          >
            <Lock size={13} />
          </button>
          <button
            type="button"
            className="icon-btn-sm"
            title="Snooze Delete (Demo 15s return)"
            onClick={onSnooze15s}
          >
            <Timer size={13} />
          </button>
        </div>
      </div>
    </div>
  );
};
