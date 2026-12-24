import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { registerRootComponent } from 'expo';
import { StatusBar } from 'expo-status-bar';
import {
  AppState,
  AppStateStatus,
  BackHandler,
  FlatList,
  Platform,
  StatusBar as RNStatusBar,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import {
  SafeAreaProvider,
  useSafeAreaInsets,
} from 'react-native-safe-area-context';
import * as ExpoCrypto from 'expo-crypto';
import {
  BackupTargetConfig,
  DeviceProfile,
  Note,
  NoteSearchResult,
  SafeConfig,
  SyncVaultContext,
  TextHighlightSegment,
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
  formatKeyFingerprint,
  formatMatchCountLabel,
  formatSnoozeRemaining,
  isSearchQueryActive,
  moveNoteToSafe,
  permanentlyDeleteNoteTombstone,
  processSnoozeAndTrashLifecycle,
  recordNoteVersionAndCompact,
  registerSecureRandomProvider,
  removeNoteFromSafe,
  restoreDeletedNote,
  searchNote,
  setupSafePin,
  snoozeDeleteNote,
  softDeleteNote,
  unlockSafeSessionWithBiometrics,
  unlockSafeSessionWithPin,
} from '@aoknotes/core';
import { PhoneBiometricKeyringAdapter } from './src/security/biometricAuth';
import { MobileVirtualizedEditor } from './src/components/MobileVirtualizedEditor';
import { MobilePairingModal } from './src/components/MobilePairingModal';
import { shareNoteFromPhoneToDesktop } from './src/utils/mobileExport';
import {
  DEFAULT_MOBILE_BACKUP_TARGETS,
  DEFAULT_MOBILE_FILE_SYNC_CONFIG,
  DEFAULT_MOBILE_SAFE_CONFIG,
  MobileFileSyncConfig,
  getInternalVaultDirectoryUri,
  loadInitialMobileVault,
  persistMobileNotes,
  reconcileMobileVaultWithFiles,
  saveMobileMeta,
  selectAndSyncExternalAndroidFolder,
} from './src/storage/hybridStorage';

type MobileTab = 'notes' | 'safe' | 'trash' | 'settings';

/**
 * Pure React Native vector-style magnifying glass search glyph (no extra icon font dependency).
 */
const SearchGlyph: React.FC<{ size?: number; color?: string }> = ({
  size = 18,
  color = '#64748b',
}) => {
  const lensSize = Math.round(size * 0.64);
  const strokeWidth = Math.max(2, Math.round(size * 0.12));
  const handleLength = Math.round(size * 0.36);

  return (
    <View style={{ width: size, height: size, position: 'relative' }}>
      <View
        style={{
          width: lensSize,
          height: lensSize,
          borderRadius: lensSize / 2,
          borderWidth: strokeWidth,
          borderColor: color,
          position: 'absolute',
          top: 1,
          left: 1,
        }}
      />
      <View
        style={{
          width: handleLength,
          height: strokeWidth,
          backgroundColor: color,
          borderRadius: strokeWidth / 2,
          position: 'absolute',
          bottom: Math.round(size * 0.15),
          right: Math.round(size * 0.05),
          transform: [{ rotate: '45deg' }],
        }}
      />
    </View>
  );
};

const renderHighlightedSegments = (segments: TextHighlightSegment[]) =>
  segments.map((seg, idx) =>
    seg.isMatch ? (
      <Text key={idx} style={styles.searchHighlight}>
        {seg.text}
      </Text>
    ) : (
      <Text key={idx}>{seg.text}</Text>
    )
  );

/**
 * Global Safe Shell that wraps the entire application so every screen and modal
 * automatically respects the device's top camera cutout / notch / status bar and bottom gesture bar.
 */
const GlobalAppSafeShell: React.FC<{
  backgroundColor?: string;
  children: React.ReactNode;
}> = ({ backgroundColor = '#ffffff', children }) => {
  const insets = useSafeAreaInsets();
  const fallbackAndroidTop =
    Platform.OS === 'android' ? RNStatusBar.currentHeight ?? 28 : 0;
  const safeTopPadding = Math.max(insets.top, fallbackAndroidTop);

  return (
    <View
      style={[
        styles.globalSafeShell,
        {
          backgroundColor,
          paddingTop: safeTopPadding,
          paddingBottom: insets.bottom,
          paddingLeft: insets.left,
          paddingRight: insets.right,
        },
      ]}
    >
      {children}
    </View>
  );
};

export default function App() {
  const [notes, setNotes] = useState<Note[]>([]);
  const [safeConfig, setSafeConfig] = useState<SafeConfig>(DEFAULT_MOBILE_SAFE_CONFIG);
  const [backupTargets, setBackupTargets] = useState<BackupTargetConfig[]>(
    DEFAULT_MOBILE_BACKUP_TARGETS
  );
  const [fileSyncConfig, setFileSyncConfig] = useState<MobileFileSyncConfig>(
    DEFAULT_MOBILE_FILE_SYNC_CONFIG
  );
  const [deviceProfile, setDeviceProfile] = useState<DeviceProfile>(() =>
    createLocalDeviceProfile(Platform.OS === 'ios' ? 'ios' : 'android', 'Mobile Phone')
  );
  const [vaultIdentity, setVaultIdentity] = useState<VaultIdentity>(() =>
    createVaultIdentity(
      createLocalDeviceProfile(Platform.OS === 'ios' ? 'ios' : 'android', 'Mobile Phone')
    )
  );
  const [vaultLoaded, setVaultLoaded] = useState(false);
  const [cloudSubkeyBase64, setCloudSubkeyBase64] = useState<string | undefined>(undefined);
  const [pairingModalVisible, setPairingModalVisible] = useState(false);
  const [pairingModalTab, setPairingModalTab] = useState<'join' | 'pair' | 'recovery'>('join');
  const [pcOnlineStatus, setPcOnlineStatus] = useState<{
    online: boolean;
    details?: string;
  } | null>(null);
  const [busySyncId, setBusySyncId] = useState<string | null>(null);

  const [activeTab, setActiveTab] = useState<MobileTab>('notes');
  const [searchQuery, setSearchQuery] = useState('');
  const [searchCaseSensitive, setSearchCaseSensitive] = useState(false);
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [safeSessionKey, setSafeSessionKey] = useState<CryptoKey | null>(null);
  const [decryptedSafeMap, setDecryptedSafeMap] = useState<Record<string, Note>>({});
  const [pinInput, setPinInput] = useState('');
  const [newPinInput, setNewPinInput] = useState('');
  const [pendingNoteToLock, setPendingNoteToLock] = useState<Note | null>(null);
  const [bannerMsg, setBannerMsg] = useState<string | null>(null);

  const biometricAdapter = useMemo(() => new PhoneBiometricKeyringAdapter(), []);
  const notesRef = useRef(notes);
  notesRef.current = notes;
  const fileSyncConfigRef = useRef(fileSyncConfig);
  fileSyncConfigRef.current = fileSyncConfig;
  const searchInputRef = useRef<React.ComponentRef<typeof TextInput> | null>(null);

  const saveAndMirrorNotes = useCallback(
    (nextNotes: Note[], customFileSync?: MobileFileSyncConfig) => {
      setNotes(nextNotes);
      notesRef.current = nextNotes;
      void persistMobileNotes(nextNotes, customFileSync ?? fileSyncConfigRef.current);
    },
    []
  );

  // Register hardware CSPRNG from expo-crypto for pureCrypto.ts random bytes on iOS/Android
  useEffect(() => {
    registerSecureRandomProvider((length: number) => ExpoCrypto.getRandomBytes(length));
    return () => registerSecureRandomProvider(null);
  }, []);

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

  const syncContextRef = useRef(syncContext);
  syncContextRef.current = syncContext;

  const updateVaultIdentity = useCallback((nextVault: VaultIdentity) => {
    setVaultIdentity(nextVault);
    void saveMobileMeta('vaultIdentity', nextVault);
  }, []);

  // 1. Initial Load from Hybrid SQLite + `AOKnotes/` File Mirror
  useEffect(() => {
    void (async () => {
      const loaded = await loadInitialMobileVault();
      setNotes(loaded.notes);
      notesRef.current = loaded.notes;
      setSafeConfig(loaded.safeConfig);
      setBackupTargets(loaded.backupTargets);
      setFileSyncConfig(loaded.fileSyncConfig);
      fileSyncConfigRef.current = loaded.fileSyncConfig;
      setDeviceProfile(loaded.deviceProfile);
      setVaultIdentity(loaded.vaultIdentity);
      setVaultLoaded(true);

      if (loaded.reconcileSummary) {
        setBannerMsg(`📂 ${loaded.reconcileSummary}`);
      }
    })();
  }, []);

  // 2. Reconcile external `.md` and `.aok.json` file edits whenever the app returns to foreground
  useEffect(() => {
    const subscription = AppState.addEventListener(
      'change',
      (nextState: AppStateStatus) => {
        if (nextState === 'active') {
          void (async () => {
            const res = await reconcileMobileVaultWithFiles(
              notesRef.current,
              fileSyncConfigRef.current
            );
            if (res.changed) {
              setNotes(res.notes);
              notesRef.current = res.notes;
              setBannerMsg(
                `📂 Reconciled external edits from ${fileSyncConfigRef.current.folderName}/ (${res.externalMarkdownUpdatesCount} updated, ${res.externalMarkdownImportsCount} imported)`
              );
            }
          })();
        }
      }
    );
    return () => subscription.remove();
  }, []);

  // 3. Watchdog for Snooze-Delete automatic restoration
  useEffect(() => {
    const timer = setInterval(() => {
      const report = processSnoozeAndTrashLifecycle(
        notesRef.current,
        Date.now(),
        deviceProfile.deviceId
      );
      if (report.changed) {
        saveAndMirrorNotes(report.notes);
        if (report.restoredFromSnooze.length > 0) {
          setBannerMsg(
            `⏰ Restored from Snooze: ${report.restoredFromSnooze[0].title || 'Note'}`
          );
        }
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [saveAndMirrorNotes, deviceProfile.deviceId]);

  // 4. Automatic Background Sync with Personal PC while PC Daemon is running on Wi-Fi / LAN
  useEffect(() => {
    if (!vaultLoaded) return;
    const pcTarget = backupTargets.find((t) => t.type === 'pc-local');
    if (!pcTarget || !pcTarget.autoSyncWhenAvailable) {
      return;
    }

    let cancelled = false;
    const provider = createBackupProvider(pcTarget);

    const pollPcSync = async () => {
      const status = await provider.testConnection();
      if (cancelled) return;
      setPcOnlineStatus(status);
      if (status.online) {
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
              outcome.vaultMeta.safeKeyFingerprint !==
                syncContextRef.current.safeKeyFingerprint
            ) {
              setBannerMsg(
                '⚠️ Safe key mismatch with Personal PC — open Settings → Device Pairing to merge or pair.'
              );
            }
          }
          if (outcome.result.pulledCount > 0) {
            saveAndMirrorNotes(outcome.mergedNotes);
          }
        } catch (err) {
          if (!cancelled && err instanceof VaultMismatchError) {
            setBannerMsg(
              `⚠️ Personal PC holds a different vault (${err.daemonVaultId}). Scan QR or enter code in Settings → Device Pairing.`
            );
          }
        }
      }
    };

    void pollPcSync();
    const timer = setInterval(pollPcSync, 12_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [vaultLoaded, backupTargets, saveAndMirrorNotes, updateVaultIdentity]);

  // 5. Decrypt Safe notes & derive Cloud E2EE subkey when Safe session is unlocked
  useEffect(() => {
    if (!safeSessionKey) {
      setDecryptedSafeMap({});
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
      const map: Record<string, Note> = {};
      for (const n of notes) {
        if (n.lock.inSafe && n.status !== 'deleted') {
          try {
            map[n.id] = await decryptSafeNoteForSession(n, safeSessionKey);
          } catch {
            map[n.id] = n;
          }
        }
      }
      if (active) {
        setDecryptedSafeMap(map);
      }
    })();
    return () => {
      active = false;
    };
  }, [safeSessionKey, notes]);

  const updateBackupTarget = (id: string, patch: Partial<BackupTargetConfig>) => {
    setBackupTargets((prev) => {
      const next = prev.map((t) => (t.id === id ? { ...t, ...patch } : t));
      void saveMobileMeta('backupTargets', next);
      return next;
    });
  };

  const updateFileSyncSettings = (patch: Partial<MobileFileSyncConfig>) => {
    setFileSyncConfig((prev) => {
      const next: MobileFileSyncConfig = { ...prev, ...patch };
      fileSyncConfigRef.current = next;
      void saveMobileMeta('fileSyncConfig', next);
      void persistMobileNotes(notesRef.current, next);
      return next;
    });
  };

  const handleSaveNote = async (
    noteId: string,
    title: string,
    content: string,
    flushedOnExit: boolean
  ) => {
    const idx = notesRef.current.findIndex((n) => n.id === noteId);
    if (idx === -1) return;
    const existing = notesRef.current[idx];
    const plainPrev = decryptedSafeMap[noteId] ?? existing;
    const now = Date.now();
    const versions = recordNoteVersionAndCompact(
      plainPrev,
      plainPrev.content,
      content,
      now,
      flushedOnExit
    );

    let updated: Note = {
      ...plainPrev,
      title,
      content,
      preview: existing.lock.inSafe ? '🔒 Protected in Safe' : content.slice(0, 140),
      updatedAt: now,
      hlcTimestamp: advanceHlcTimestamp(
        deviceProfile.deviceId,
        existing.hlcTimestamp,
        now
      ),
      versions,
    };

    if (existing.lock.inSafe && safeSessionKey) {
      setDecryptedSafeMap((prev) => ({ ...prev, [noteId]: updated }));
      updated = await encryptSafeNoteForStorage(updated, safeSessionKey);
    }

    const next = notesRef.current.slice();
    next[idx] = updated;
    saveAndMirrorNotes(next);
  };

  const handleToggleSafe = async (note: Note) => {
    if (!safeConfig.isConfigured) {
      setPendingNoteToLock(note);
      setEditingNoteId(null);
      setActiveTab('safe');
      setBannerMsg('Create a new Safe PIN to lock this page into your Safe.');
      return;
    }

    if (!safeSessionKey) {
      setPendingNoteToLock(note);
      setEditingNoteId(null);
      setActiveTab('safe');
      return;
    }

    if (note.lock.inSafe) {
      const unlocked = await removeNoteFromSafe(
        note,
        safeSessionKey,
        deviceProfile.deviceId
      );
      saveAndMirrorNotes(notesRef.current.map((n) => (n.id === note.id ? unlocked : n)));
    } else {
      const locked = await moveNoteToSafe(note, safeSessionKey, deviceProfile.deviceId);
      saveAndMirrorNotes(notesRef.current.map((n) => (n.id === note.id ? locked : n)));
      setEditingNoteId(null);
      setActiveTab('safe');
    }
  };

  const handleRunTargetDeltaSync = async (target: BackupTargetConfig) => {
    setBusySyncId(target.id);
    try {
      const provider = createBackupProvider(target);
      const outcome = await provider.syncDelta(
        notesRef.current,
        target.lastSyncCursor,
        syncContextRef.current
      );
      updateBackupTarget(target.id, {
        lastSyncedAt: outcome.result.syncedAt,
        lastSyncCursor: outcome.newCursor,
      });
      if (outcome.vaultMeta) {
        updateVaultIdentity(outcome.vaultMeta);
      }
      saveAndMirrorNotes(outcome.mergedNotes);
      setBannerMsg(
        `✅ Synced with ${target.displayName} (${outcome.result.pushedCount} pushed, ${outcome.result.pulledCount} pulled)`
      );
    } catch (err) {
      setBannerMsg(
        `⚠️ Sync failed for ${target.displayName}: ${
          err instanceof Error ? err.message : 'Endpoint unreachable'
        }`
      );
    } finally {
      setBusySyncId(null);
    }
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
      await saveMobileMeta('safeConfig', params.nextSafeConfig);
    }
    if (params.nextSessionMasterKey) {
      setSafeSessionKey(params.nextSessionMasterKey);
    }

    const workingNotes = params.nextNotes ?? notesRef.current;
    if (params.nextNotes) {
      saveAndMirrorNotes(params.nextNotes);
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
      await saveMobileMeta('backupTargets', nextTargets);
    }

    const updatedPcTarget = nextTargets.find((t) => t.type === 'pc-local');
    if (updatedPcTarget) {
      try {
        const provider = createBackupProvider(updatedPcTarget);
        const outcome = await provider.syncDelta(workingNotes, undefined, {
          vaultId: params.nextVaultIdentity.vaultId,
          vaultName: params.nextVaultIdentity.vaultName,
          device: deviceProfile,
          safeKeyFingerprint:
            params.nextSafeConfig?.safeKeyFingerprint ??
            params.nextVaultIdentity.safeKeyFingerprint,
        });
        saveAndMirrorNotes(outcome.mergedNotes);
        if (outcome.vaultMeta) {
          updateVaultIdentity(outcome.vaultMeta);
        }
        setBannerMsg(
          `🔗 Paired with Vault ${params.nextVaultIdentity.vaultId}! Pulled ${outcome.result.pulledCount} note(s).`
        );
        return;
      } catch {
        // Offline Recovery Key import succeeded; LAN sync will catch up when PC Daemon is reachable
      }
    }

    setBannerMsg(
      `🔗 Linked to Vault ${params.nextVaultIdentity.vaultId} with your local phone Safe PIN!`
    );
  };

  const handleRunOneTimeSnapshot = async (target: BackupTargetConfig) => {
    setBusySyncId(`${target.id}-snap`);
    try {
      const provider = createBackupProvider(target);
      const result = await provider.manualOneTimeBackup(notesRef.current);
      updateBackupTarget(target.id, { lastSyncedAt: result.syncedAt });
      setBannerMsg(
        `💾 Snapshot saved (${result.snapshotPath || `${result.pushedCount} notes`})`
      );
    } catch (err) {
      setBannerMsg(
        `⚠️ Snapshot failed: ${
          err instanceof Error ? err.message : 'Check connection'
        }`
      );
    } finally {
      setBusySyncId(null);
    }
  };

  const pcTarget =
    backupTargets.find((t) => t.type === 'pc-local') ?? DEFAULT_MOBILE_BACKUP_TARGETS[0];
  const cloudTargets = backupTargets.filter((t) => t.type !== 'pc-local');

  const searchActive = isSearchQueryActive(searchQuery);

  const activeBoardBaseNotes = useMemo(
    () => notes.filter((n) => n.status === 'active' && !n.lock.inSafe),
    [notes]
  );

  const unlockedSafeNotes = useMemo(
    () =>
      notes
        .filter((n) => n.status === 'active' && n.lock.inSafe)
        .map((n) => decryptedSafeMap[n.id] ?? n),
    [notes, decryptedSafeMap]
  );

  const boardSearchResults = useMemo(() => {
    const map = new Map<string, NoteSearchResult>();
    if (!searchActive) return map;
    for (const n of activeBoardBaseNotes) {
      const result = searchNote(n, searchQuery, {
        caseSensitive: searchCaseSensitive,
        previewMaxLength: 160,
        previewContextBefore: 40,
      });
      if (result) {
        map.set(n.id, result);
      }
    }
    return map;
  }, [activeBoardBaseNotes, searchActive, searchQuery, searchCaseSensitive]);

  const safeSearchResults = useMemo(() => {
    const map = new Map<string, NoteSearchResult>();
    if (!searchActive || !safeSessionKey) return map;
    for (const n of unlockedSafeNotes) {
      const result = searchNote(n, searchQuery, {
        caseSensitive: searchCaseSensitive,
        previewMaxLength: 160,
        previewContextBefore: 40,
      });
      if (result) {
        map.set(n.id, result);
      }
    }
    return map;
  }, [unlockedSafeNotes, safeSessionKey, searchActive, searchQuery, searchCaseSensitive]);

  const displayedBoardNotes = useMemo(() => {
    if (!searchActive) return activeBoardBaseNotes;
    return activeBoardBaseNotes.filter((n) => boardSearchResults.has(n.id));
  }, [activeBoardBaseNotes, searchActive, boardSearchResults]);

  const displayedSafeNotes = useMemo(() => {
    if (!searchActive || !safeSessionKey) return unlockedSafeNotes;
    return unlockedSafeNotes.filter((n) => safeSearchResults.has(n.id));
  }, [unlockedSafeNotes, safeSessionKey, searchActive, safeSearchResults]);

  const totalBoardMatchesCount = useMemo(() => {
    let total = 0;
    for (const r of boardSearchResults.values()) {
      total += r.totalMatches;
    }
    return total;
  }, [boardSearchResults]);

  const handleOpenSearchKeyboard = useCallback(() => {
    if (
      activeTab === 'trash' ||
      activeTab === 'settings' ||
      (activeTab === 'safe' && !safeSessionKey)
    ) {
      setActiveTab('notes');
    }

    const input = searchInputRef.current;
    if (!input) return;

    if (input.isFocused()) {
      input.blur();
      setTimeout(() => {
        searchInputRef.current?.focus();
      }, 40);
    } else {
      input.focus();
    }
  }, [activeTab, safeSessionKey]);

  const activeNote = editingNoteId
    ? decryptedSafeMap[editingNoteId] ?? notes.find((n) => n.id === editingNoteId) ?? null
    : null;

  const backNavStateRef = useRef({
    editingNoteId,
    pairingModalVisible,
    activeTab,
    searchQuery,
  });
  backNavStateRef.current = {
    editingNoteId,
    pairingModalVisible,
    activeTab,
    searchQuery,
  };

  // Register Android hardware / gesture back listener once on mount so child screens
  // (like MobileVirtualizedEditor) always stay ahead of it in BackHandler's LIFO stack.
  useEffect(() => {
    if (Platform.OS !== 'android') return;

    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      const state = backNavStateRef.current;

      if (state.editingNoteId) {
        setEditingNoteId(null);
        return true;
      }

      if (state.pairingModalVisible) {
        setPairingModalVisible(false);
        return true;
      }

      if (state.activeTab !== 'notes') {
        setActiveTab('notes');
        return true;
      }

      if (state.searchQuery.length > 0) {
        setSearchQuery('');
        searchInputRef.current?.blur();
        return true;
      }

      if (searchInputRef.current?.isFocused()) {
        searchInputRef.current.blur();
        return true;
      }

      // Already on the root Notes screen: consume Back instead of exiting Expo Go's dev server
      return true;
    });

    return () => subscription.remove();
  }, []);

  return (
    <SafeAreaProvider>
      <StatusBar style="dark" />
      <GlobalAppSafeShell
        backgroundColor={activeNote ? activeNote.color || '#ffffff' : '#ffffff'}
      >
        {activeNote ? (
          <MobileVirtualizedEditor
            note={activeNote}
            initialSearchQuery={searchQuery}
            initialSearchCaseSensitive={searchCaseSensitive}
            onSaveNote={(id, t, c, exit) => void handleSaveNote(id, t, c, exit)}
            onToggleSafe={(n) => void handleToggleSafe(n)}
            onSnoozeDelete={(n, until) =>
              saveAndMirrorNotes(
                notesRef.current.map((item) =>
                  item.id === n.id
                    ? snoozeDeleteNote(n, until, Date.now(), deviceProfile.deviceId)
                    : item
                )
              )
            }
            onSoftDelete={(n) =>
              saveAndMirrorNotes(
                notesRef.current.map((item) =>
                  item.id === n.id
                    ? softDeleteNote(n, Date.now(), deviceProfile.deviceId)
                    : item
                )
              )
            }
            onShareToDesktop={(n) => void shareNoteFromPhoneToDesktop(n, pcTarget, 'md')}
            onClose={() => setEditingNoteId(null)}
          />
        ) : (
          <View style={styles.container}>
            <View style={styles.header}>
              <View>
                <Text style={styles.headerTitle}>AOKnotes</Text>
                <Text style={styles.headerSub}>
                  SQLite + {fileSyncConfig.folderName}/ (.aok.json & .md)
                </Text>
              </View>
              <TouchableOpacity
                style={styles.newBtn}
                onPress={() => {
                  const created = createNewNote({
                    title: 'New Note',
                    content: '',
                    deviceId: deviceProfile.deviceId,
                  });
                  saveAndMirrorNotes([created, ...notesRef.current]);
                  setEditingNoteId(created.id);
                }}
              >
                <Text style={styles.newBtnText}>+ New Note</Text>
              </TouchableOpacity>
            </View>

            {/* Top Exact-Match Search Bar */}
            <View style={styles.topSearchBarContainer}>
              <View style={styles.topSearchInputRow}>
                <SearchGlyph size={16} color="#64748b" />
                <TextInput
                  ref={searchInputRef}
                  style={styles.topSearchInput}
                  placeholder="Search exact text in notes (including spaces)..."
                  placeholderTextColor="#94a3b8"
                  autoCapitalize="none"
                  autoCorrect={false}
                  spellCheck={false}
                  returnKeyType="search"
                  value={searchQuery}
                  onChangeText={(txt) => {
                    setSearchQuery(txt);
                    if (
                      txt.length > 0 &&
                      (activeTab === 'trash' ||
                        activeTab === 'settings' ||
                        (activeTab === 'safe' && !safeSessionKey))
                    ) {
                      setActiveTab('notes');
                    }
                  }}
                />
                <TouchableOpacity
                  style={[
                    styles.caseToggleBtn,
                    searchCaseSensitive ? styles.caseToggleBtnActive : undefined,
                  ]}
                  onPress={() => setSearchCaseSensitive((v) => !v)}
                  accessibilityLabel="Toggle exact case matching"
                >
                  <Text
                    style={[
                      styles.caseToggleText,
                      searchCaseSensitive ? styles.caseToggleTextActive : undefined,
                    ]}
                  >
                    Aa
                  </Text>
                </TouchableOpacity>
                {searchQuery.length > 0 && (
                  <TouchableOpacity
                    style={styles.clearSearchBtn}
                    onPress={() => setSearchQuery('')}
                    accessibilityLabel="Clear search"
                  >
                    <Text style={styles.clearSearchText}>✕</Text>
                  </TouchableOpacity>
                )}
              </View>
            </View>

            {bannerMsg && (
              <TouchableOpacity style={styles.banner} onPress={() => setBannerMsg(null)}>
                <Text style={styles.bannerText}>{bannerMsg}</Text>
              </TouchableOpacity>
            )}

            <View style={styles.body}>
              {activeTab === 'notes' && (
                <>
                  {searchActive && (
                    <View style={styles.searchSummaryStrip}>
                      <Text style={styles.searchSummaryText}>
                        {displayedBoardNotes.length}{' '}
                        {displayedBoardNotes.length === 1 ? 'note' : 'notes'} •{' '}
                        {formatMatchCountLabel(totalBoardMatchesCount)}
                      </Text>
                      <TouchableOpacity onPress={() => setSearchQuery('')}>
                        <Text style={styles.searchSummaryClear}>Clear</Text>
                      </TouchableOpacity>
                    </View>
                  )}

                  <FlatList
                    data={displayedBoardNotes}
                    keyExtractor={(item) => item.id}
                    keyboardShouldPersistTaps="handled"
                    contentContainerStyle={styles.notesListContent}
                    ListEmptyComponent={
                      <View style={styles.emptySearchState}>
                        <Text style={styles.emptySearchTitle}>
                          {searchActive ? 'No matching notes' : 'No notes yet'}
                        </Text>
                        <Text style={styles.emptySearchSubtitle}>
                          {searchActive
                            ? `No notes contain the exact text "${searchQuery}".`
                            : 'Tap "+ New Note" above to create your first local note.'}
                        </Text>
                      </View>
                    }
                    renderItem={({ item }) => {
                      const matchResult = searchActive
                        ? boardSearchResults.get(item.id)
                        : undefined;
                      return (
                        <TouchableOpacity
                          style={[styles.card, { backgroundColor: item.color || '#ffffff' }]}
                          onPress={() => setEditingNoteId(item.id)}
                        >
                          <View style={styles.cardHeaderRow}>
                            <Text style={styles.cardTitle}>
                              {matchResult && item.title
                                ? renderHighlightedSegments(matchResult.titleSegments)
                                : item.title || 'Untitled'}
                            </Text>
                            {matchResult && (
                              <View style={styles.matchCountBadge}>
                                <Text style={styles.matchCountBadgeText}>
                                  {formatMatchCountLabel(matchResult.totalMatches)}
                                </Text>
                              </View>
                            )}
                          </View>

                          <Text style={styles.cardPreview} numberOfLines={3}>
                            {matchResult ? (
                              <>
                                {matchResult.previewHasLeadingEllipsis ? '…' : ''}
                                {matchResult.previewSegments.length > 0
                                  ? renderHighlightedSegments(matchResult.previewSegments)
                                  : 'Empty note'}
                                {matchResult.previewHasTrailingEllipsis ? '…' : ''}
                              </>
                            ) : (
                              item.content || 'Empty note'
                            )}
                          </Text>
                        </TouchableOpacity>
                      );
                    }}
                  />
                </>
              )}

              {activeTab === 'safe' && (
                <View style={safeSessionKey ? { flex: 1 } : styles.sectionBox}>
                  {!safeConfig.isConfigured ? (
                    <View>
                      <Text style={styles.sectionTitle}>Create Your Safe PIN</Text>
                      <TextInput
                        style={styles.input}
                        secureTextEntry
                        placeholder="Enter new 4+ digit Safe PIN..."
                        value={newPinInput}
                        onChangeText={setNewPinInput}
                      />
                      <TouchableOpacity
                        style={styles.primaryBtn}
                        onPress={async () => {
                          try {
                            const { config, sessionMasterKey } = await setupSafePin(
                              newPinInput,
                              {
                                enableBiometrics: true,
                                biometricAdapter,
                              }
                            );
                            setSafeConfig(config);
                            await saveMobileMeta('safeConfig', config);
                            if (config.safeKeyFingerprint) {
                              updateVaultIdentity({
                                ...vaultIdentity,
                                safeKeyFingerprint: config.safeKeyFingerprint,
                              });
                            }
                            setSafeSessionKey(sessionMasterKey);
                            setNewPinInput('');
                            if (pendingNoteToLock) {
                              const locked = await moveNoteToSafe(
                                pendingNoteToLock,
                                sessionMasterKey,
                                deviceProfile.deviceId
                              );
                              saveAndMirrorNotes(
                                notesRef.current.map((n) =>
                                  n.id === locked.id ? locked : n
                                )
                              );
                              setPendingNoteToLock(null);
                              setBannerMsg('🔒 Safe PIN created & note moved to Safe!');
                            } else {
                              setBannerMsg('🔒 Safe PIN created & Safe unlocked!');
                            }
                          } catch (err) {
                            setBannerMsg(
                              `⚠️ ${
                                err instanceof Error
                                  ? err.message
                                  : 'Could not set Safe PIN.'
                              }`
                            );
                          }
                        }}
                      >
                        <Text style={styles.primaryBtnText}>
                          Set Safe PIN & Unlock Safe
                        </Text>
                      </TouchableOpacity>
                    </View>
                  ) : !safeSessionKey ? (
                    <View>
                      <Text style={styles.sectionTitle}>
                        🔒 Safe Locked (1 Login Unlocks All)
                      </Text>
                      <TextInput
                        style={styles.input}
                        secureTextEntry
                        placeholder="Enter Safe PIN..."
                        value={pinInput}
                        onChangeText={setPinInput}
                      />
                      <TouchableOpacity
                        style={styles.primaryBtn}
                        onPress={async () => {
                          try {
                            const { sessionMasterKey } = await unlockSafeSessionWithPin(
                              pinInput,
                              safeConfig
                            );
                            setSafeSessionKey(sessionMasterKey);
                            setPinInput('');
                            setBannerMsg('🔓 Safe unlocked!');
                          } catch (err) {
                            setBannerMsg(
                              `⚠️ ${
                                err instanceof Error
                                  ? err.message
                                  : 'Incorrect Safe PIN.'
                              }`
                            );
                          }
                        }}
                      >
                        <Text style={styles.primaryBtnText}>Unlock Safe with PIN</Text>
                      </TouchableOpacity>

                      <TouchableOpacity
                        style={[
                          styles.primaryBtn,
                          { marginTop: 10, backgroundColor: '#0d9488' },
                        ]}
                        onPress={async () => {
                          try {
                            const { sessionMasterKey } =
                              await unlockSafeSessionWithBiometrics(
                                safeConfig,
                                biometricAdapter
                              );
                            setSafeSessionKey(sessionMasterKey);
                            setBannerMsg('🔓 Safe unlocked with biometrics!');
                          } catch (err) {
                            setBannerMsg(
                              `⚠️ ${
                                err instanceof Error
                                  ? err.message
                                  : 'Biometric unlock failed.'
                              }`
                            );
                          }
                        }}
                      >
                        <Text style={styles.primaryBtnText}>
                          Unlock with Phone Biometrics
                        </Text>
                      </TouchableOpacity>
                    </View>
                  ) : (
                    <FlatList
                      data={displayedSafeNotes}
                      keyExtractor={(item) => item.id}
                      keyboardShouldPersistTaps="handled"
                      contentContainerStyle={styles.notesListContent}
                      ListEmptyComponent={
                        <View style={styles.emptySearchState}>
                          <Text style={styles.emptySearchTitle}>
                            {searchActive
                              ? 'No matching Safe notes'
                              : 'Your Safe is empty'}
                          </Text>
                          <Text style={styles.emptySearchSubtitle}>
                            {searchActive
                              ? `No unlocked Safe notes contain "${searchQuery}".`
                              : 'Move notes to your Safe to protect them with AES-256-GCM encryption.'}
                          </Text>
                        </View>
                      }
                      renderItem={({ item }) => {
                        const matchResult = searchActive
                          ? safeSearchResults.get(item.id)
                          : undefined;
                        return (
                          <TouchableOpacity
                            style={styles.card}
                            onPress={() => setEditingNoteId(item.id)}
                          >
                            <View style={styles.cardHeaderRow}>
                              <Text style={styles.cardTitle}>
                                🔒{' '}
                                {matchResult && item.title
                                  ? renderHighlightedSegments(matchResult.titleSegments)
                                  : item.title || 'Safe Note'}
                              </Text>
                              {matchResult && (
                                <View style={styles.matchCountBadge}>
                                  <Text style={styles.matchCountBadgeText}>
                                    {formatMatchCountLabel(matchResult.totalMatches)}
                                  </Text>
                                </View>
                              )}
                            </View>
                            <Text style={styles.cardPreview} numberOfLines={3}>
                              {matchResult ? (
                                <>
                                  {matchResult.previewHasLeadingEllipsis ? '…' : ''}
                                  {matchResult.previewSegments.length > 0
                                    ? renderHighlightedSegments(matchResult.previewSegments)
                                    : 'Empty note'}
                                  {matchResult.previewHasTrailingEllipsis ? '…' : ''}
                                </>
                              ) : (
                                item.content || 'Empty note'
                              )}
                            </Text>
                          </TouchableOpacity>
                        );
                      }}
                    />
                  )}
                </View>
              )}

              {activeTab === 'trash' && (
                <FlatList
                  data={notes.filter(
                    (n) => n.status === 'snooze_deleted' || n.status === 'trashed'
                  )}
                  keyExtractor={(item) => item.id}
                  renderItem={({ item }) => (
                    <View style={styles.card}>
                      <Text style={styles.cardTitle}>
                        {item.status === 'snooze_deleted' && item.snoozeUntil
                          ? `⏰ ${item.title} (${formatSnoozeRemaining(item.snoozeUntil)})`
                          : `🗑️ ${item.title}`}
                      </Text>
                      <View style={{ flexDirection: 'row', gap: 16, marginTop: 8 }}>
                        <TouchableOpacity
                          onPress={() =>
                            saveAndMirrorNotes(
                              notesRef.current.map((n) =>
                                n.id === item.id
                                  ? restoreDeletedNote(n, Date.now(), deviceProfile.deviceId)
                                  : n
                              )
                            )
                          }
                        >
                          <Text style={{ color: '#2563eb', fontWeight: '600' }}>
                            Restore Note Now
                          </Text>
                        </TouchableOpacity>
                        <TouchableOpacity
                          onPress={() => {
                            saveAndMirrorNotes(
                              notesRef.current.map((n) =>
                                n.id === item.id
                                  ? permanentlyDeleteNoteTombstone(
                                      n,
                                      deviceProfile.deviceId,
                                      Date.now()
                                    )
                                  : n
                              )
                            );
                            setBannerMsg('🗑️ Permanently deleted across paired devices.');
                          }}
                        >
                          <Text style={{ color: '#dc2626', fontWeight: '600' }}>
                            Delete Forever
                          </Text>
                        </TouchableOpacity>
                      </View>
                    </View>
                  )}
                />
              )}

              {activeTab === 'settings' && (
                <ScrollView
                  showsVerticalScrollIndicator={false}
                  contentContainerStyle={{ paddingBottom: 24, gap: 14 }}
                >
                  {/* 0. Vault Identity & Zero-Knowledge Device Pairing (QR Scanner + Text Code + Recovery Key) */}
                  <View style={styles.sectionBox}>
                    <Text style={styles.sectionTitle}>
                      🔗 Vault Identity &amp; Device Pairing (QR / Code)
                    </Text>
                    <Text style={styles.helperText}>
                      Pair this phone with your Personal PC &amp; Web browser by scanning a QR code
                      or entering a Pairing Code. Paired devices share one encrypted Safe key while
                      each device keeps its own separate local Safe PIN.
                    </Text>
                    <Text style={styles.pathBadge}>
                      Vault: {vaultIdentity.vaultId} • Safe Key ID:{' '}
                      {formatKeyFingerprint(safeConfig.safeKeyFingerprint)} •{' '}
                      {vaultIdentity.pairedDevices.length} device(s)
                    </Text>
                    <View style={styles.btnRow}>
                      <TouchableOpacity
                        style={[styles.primaryBtn, { flex: 1 }]}
                        onPress={() => {
                          setPairingModalTab('join');
                          setPairingModalVisible(true);
                        }}
                      >
                        <Text style={styles.primaryBtnText}>📷 Scan QR / Join Vault</Text>
                      </TouchableOpacity>
                      <TouchableOpacity
                        style={[styles.secondaryBtn, { flex: 1 }]}
                        onPress={() => {
                          setPairingModalTab('pair');
                          setPairingModalVisible(true);
                        }}
                      >
                        <Text style={styles.secondaryBtnText}>Pair Another Device</Text>
                      </TouchableOpacity>
                    </View>
                  </View>

                  {/* 1. Local Device File Sync & Mirroring (Defaults to AOKnotes folder, both .aok.json & .md) */}
                  <View style={styles.sectionBox}>
                    <Text style={styles.sectionTitle}>
                      📂 Local Device File Sync (Hybrid SQLite + Files)
                    </Text>
                    <Text style={styles.helperText}>
                      Notes live in fast SQLite and automatically mirror to your device&apos;s{' '}
                      <Text style={{ fontWeight: '700' }}>
                        {fileSyncConfig.folderName}/
                      </Text>{' '}
                      folder as both lossless <Text style={{ fontWeight: '700' }}>.aok.json</Text>{' '}
                      and editable <Text style={{ fontWeight: '700' }}>.md</Text> files. External
                      edits to .md files are reconciled with full version history.
                    </Text>

                    <Text style={styles.fieldLabel}>
                      Vault Folder Name (Default: AOKnotes)
                    </Text>
                    <TextInput
                      style={styles.input}
                      placeholder="AOKnotes"
                      value={fileSyncConfig.folderName}
                      onChangeText={(txt) =>
                        updateFileSyncSettings({ folderName: txt || 'AOKnotes' })
                      }
                    />

                    <Text style={styles.pathBadge}>
                      Active Vault Path:{' '}
                      {fileSyncConfig.externalDirectoryUri ||
                        getInternalVaultDirectoryUri(fileSyncConfig.folderName)}
                    </Text>

                    <View style={styles.switchRow}>
                      <Text style={styles.switchLabel}>
                        Mirror lossless .aok.json files
                      </Text>
                      <Switch
                        value={fileSyncConfig.mirrorJson}
                        onValueChange={(val) =>
                          updateFileSyncSettings({ mirrorJson: val })
                        }
                      />
                    </View>

                    <View style={styles.switchRow}>
                      <Text style={styles.switchLabel}>
                        Mirror editable .md Markdown files
                      </Text>
                      <Switch
                        value={fileSyncConfig.mirrorMarkdown}
                        onValueChange={(val) =>
                          updateFileSyncSettings({ mirrorMarkdown: val })
                        }
                      />
                    </View>

                    <View style={styles.btnRow}>
                      <TouchableOpacity
                        style={[styles.secondaryBtn, { flex: 1 }]}
                        onPress={async () => {
                          const res = await reconcileMobileVaultWithFiles(
                            notesRef.current,
                            fileSyncConfig
                          );
                          if (res.changed) {
                            setNotes(res.notes);
                            notesRef.current = res.notes;
                          }
                          setBannerMsg(
                            `📂 Scanned ${fileSyncConfig.folderName}/ (${res.externalMarkdownUpdatesCount} external .md edits, ${res.externalMarkdownImportsCount} new files)`
                          );
                        }}
                      >
                        <Text style={styles.secondaryBtnText}>
                          Re-scan {fileSyncConfig.folderName}/ Files
                        </Text>
                      </TouchableOpacity>

                      {Platform.OS === 'android' && (
                        <TouchableOpacity
                          style={[styles.primaryBtn, { flex: 1 }]}
                          onPress={async () => {
                            const res = await selectAndSyncExternalAndroidFolder(
                              notesRef.current,
                              fileSyncConfig
                            );
                            if (res.selectedUri) {
                              setFileSyncConfig(res.updatedConfig);
                              fileSyncConfigRef.current = res.updatedConfig;
                              setBannerMsg(
                                `📂 Synced ${res.exportedCount} files to external folder!`
                              );
                            }
                          }}
                        >
                          <Text style={styles.primaryBtnText}>
                            Choose External Folder
                          </Text>
                        </TouchableOpacity>
                      )}
                    </View>
                  </View>

                  {/* 2. Personal PC Local Wi-Fi / LAN Sync */}
                  <View style={styles.sectionBox}>
                    <Text style={styles.sectionTitle}>
                      💻 Personal PC Sync (Local Wi-Fi / LAN)
                    </Text>
                    <Text style={styles.helperText}>
                      {pcOnlineStatus?.online
                        ? `🟢 ${pcOnlineStatus.details || 'PC Daemon Online'}`
                        : '⚪ PC Daemon Offline (Run npm run dev:daemon on your PC)'}
                    </Text>

                    <View style={styles.switchRow}>
                      <Text style={styles.switchLabel}>
                        Auto-sync while Personal PC is running
                      </Text>
                      <Switch
                        value={pcTarget.autoSyncWhenAvailable}
                        onValueChange={(val) =>
                          updateBackupTarget(pcTarget.id, {
                            autoSyncWhenAvailable: val,
                          })
                        }
                      />
                    </View>

                    <Text style={styles.fieldLabel}>Personal PC LAN Endpoint URL</Text>
                    <TextInput
                      style={styles.input}
                      placeholder="http://192.168.1.100:4545"
                      value={pcTarget.endpointUrl}
                      onChangeText={(txt) =>
                        updateBackupTarget(pcTarget.id, { endpointUrl: txt })
                      }
                    />

                    <Text style={styles.fieldLabel}>
                      Optional LAN Pairing Token
                    </Text>
                    <TextInput
                      style={styles.input}
                      secureTextEntry
                      placeholder="Leave blank or enter pairing token"
                      value={pcTarget.pairingTokenOrApiKey ?? ''}
                      onChangeText={(txt) =>
                        updateBackupTarget(pcTarget.id, {
                          pairingTokenOrApiKey: txt,
                        })
                      }
                    />

                    <View style={styles.btnRow}>
                      <TouchableOpacity
                        style={[styles.primaryBtn, { flex: 1 }]}
                        disabled={busySyncId === pcTarget.id}
                        onPress={() => void handleRunTargetDeltaSync(pcTarget)}
                      >
                        <Text style={styles.primaryBtnText}>
                          {busySyncId === pcTarget.id ? 'Syncing...' : 'Sync Now with PC'}
                        </Text>
                      </TouchableOpacity>

                      <TouchableOpacity
                        style={[styles.secondaryBtn, { flex: 1 }]}
                        disabled={busySyncId === `${pcTarget.id}-snap`}
                        onPress={() => void handleRunOneTimeSnapshot(pcTarget)}
                      >
                        <Text style={styles.secondaryBtnText}>One-Time PC Backup</Text>
                      </TouchableOpacity>
                    </View>
                  </View>

                  {/* 3. Google Drive / WebDAV / S3 Cloud Sync */}
                  <View style={styles.sectionBox}>
                    <Text style={styles.sectionTitle}>
                      ☁️ Google Drive, WebDAV & S3 Cloud Sync
                    </Text>
                    {cloudTargets.map((target) => (
                      <View key={target.id} style={styles.cloudCard}>
                        <View style={styles.switchRow}>
                          <Text style={styles.cloudTitle}>{target.displayName}</Text>
                          <Switch
                            value={target.enabled}
                            onValueChange={(val) =>
                              updateBackupTarget(target.id, { enabled: val })
                            }
                          />
                        </View>

                        {target.enabled && (
                          <View style={{ marginTop: 8 }}>
                            <Text style={styles.fieldLabel}>
                              Cloud Endpoint / Folder URL
                            </Text>
                            <TextInput
                              style={styles.input}
                              value={target.endpointUrl}
                              onChangeText={(txt) =>
                                updateBackupTarget(target.id, { endpointUrl: txt })
                              }
                            />

                            <Text style={styles.fieldLabel}>
                              Target Folder (Default: /AOKnotes)
                            </Text>
                            <TextInput
                              style={styles.input}
                              value={target.bucketOrFolder ?? '/AOKnotes'}
                              onChangeText={(txt) =>
                                updateBackupTarget(target.id, {
                                  bucketOrFolder: txt,
                                })
                              }
                            />

                            <View style={styles.switchRow}>
                              <Text style={styles.switchLabel}>
                                Encrypt client-side before upload
                              </Text>
                              <Switch
                                value={target.encryptBeforeUpload}
                                onValueChange={(val) =>
                                  updateBackupTarget(target.id, {
                                    encryptBeforeUpload: val,
                                  })
                                }
                              />
                            </View>

                            <View style={styles.btnRow}>
                              <TouchableOpacity
                                style={[styles.primaryBtn, { flex: 1 }]}
                                disabled={busySyncId === target.id}
                                onPress={() => void handleRunTargetDeltaSync(target)}
                              >
                                <Text style={styles.primaryBtnText}>
                                  {busySyncId === target.id
                                    ? 'Syncing...'
                                    : 'Sync Cloud Now'}
                                </Text>
                              </TouchableOpacity>

                              <TouchableOpacity
                                style={[styles.secondaryBtn, { flex: 1 }]}
                                onPress={() => void handleRunOneTimeSnapshot(target)}
                              >
                                <Text style={styles.secondaryBtnText}>
                                  Cloud Snapshot
                                </Text>
                              </TouchableOpacity>
                            </View>
                          </View>
                        )}
                      </View>
                    ))}
                  </View>

                  {/* 4. Local Phone Safe PIN Reset */}
                  <View style={styles.sectionBox}>
                    <Text style={styles.sectionTitle}>
                      🔒 Local Phone Safe PIN (This Device Only)
                    </Text>
                    <Text style={styles.helperText}>
                      Changing your Safe PIN here only affects this phone—your computer&apos;s PIN
                      stays independent.
                    </Text>
                    <TextInput
                      style={styles.input}
                      secureTextEntry
                      placeholder="Enter new Safe PIN (4+ chars)..."
                      value={newPinInput}
                      onChangeText={setNewPinInput}
                    />
                    <TouchableOpacity
                      style={styles.primaryBtn}
                      onPress={async () => {
                        try {
                          const { config, sessionMasterKey } =
                            await changeOrResetSafePin(newPinInput, safeConfig, {
                              unlockedSessionMasterKey: safeSessionKey ?? undefined,
                              forceResetVault: true,
                              enableBiometrics: true,
                              biometricAdapter,
                            });
                          setSafeConfig(config);
                          await saveMobileMeta('safeConfig', config);
                          setSafeSessionKey(sessionMasterKey);
                          setNewPinInput('');
                          setBannerMsg('🔒 Safe PIN updated in Settings!');
                        } catch (err) {
                          setBannerMsg(
                            `⚠️ ${
                              err instanceof Error
                                ? err.message
                                : 'Could not update Safe PIN.'
                            }`
                          );
                        }
                      }}
                    >
                      <Text style={styles.primaryBtnText}>Save New Safe PIN</Text>
                    </TouchableOpacity>
                  </View>
                </ScrollView>
              )}

              {/* Bottom-left Search Icon above the menu — focuses top search bar & opens keyboard */}
              <TouchableOpacity
                style={styles.bottomLeftSearchFab}
                onPress={handleOpenSearchKeyboard}
                activeOpacity={0.85}
                accessibilityRole="button"
                accessibilityLabel="Search notes"
              >
                <SearchGlyph size={22} color="#ffffff" />
              </TouchableOpacity>
            </View>

            <View style={styles.tabBar}>
              {(['notes', 'safe', 'trash', 'settings'] as MobileTab[]).map((tab) => (
                <TouchableOpacity
                  key={tab}
                  style={styles.tabItem}
                  onPress={() => setActiveTab(tab)}
                >
                  <Text
                    style={[
                      styles.tabText,
                      activeTab === tab ? styles.tabTextActive : undefined,
                    ]}
                  >
                    {tab.toUpperCase()}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>
            <MobilePairingModal
              visible={pairingModalVisible}
              initialTab={pairingModalTab}
              vaultIdentity={vaultIdentity}
              deviceProfile={deviceProfile}
              pcTarget={pcTarget}
              safeConfig={safeConfig}
              safeSessionKey={safeSessionKey}
              notes={notes}
              folderName={fileSyncConfig.folderName}
              biometricAdapter={biometricAdapter}
              onCompletePairingJoin={handleCompletePairingJoin}
              onClose={() => setPairingModalVisible(false)}
              onNotify={(msg) => setBannerMsg(msg)}
            />
          </View>
        )}
      </GlobalAppSafeShell>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  globalSafeShell: { flex: 1 },
  container: { flex: 1, backgroundColor: '#f8fafc' },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    padding: 16,
    backgroundColor: '#ffffff',
    borderBottomWidth: 1,
    borderColor: '#e2e8f0',
  },
  headerTitle: { fontSize: 20, fontWeight: '700', color: '#0f172a' },
  headerSub: { fontSize: 11, color: '#64748b', marginTop: 2 },
  newBtn: {
    backgroundColor: '#2563eb',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
  },
  newBtnText: { color: '#ffffff', fontWeight: '600' },
  topSearchBarContainer: {
    backgroundColor: '#ffffff',
    paddingHorizontal: 14,
    paddingTop: 8,
    paddingBottom: 10,
    borderBottomWidth: 1,
    borderColor: '#e2e8f0',
  },
  topSearchInputRow: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#f1f5f9',
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 6,
    gap: 8,
    borderWidth: 1,
    borderColor: '#e2e8f0',
  },
  topSearchInput: {
    flex: 1,
    fontSize: 14,
    color: '#0f172a',
    paddingVertical: 4,
  },
  caseToggleBtn: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: '#cbd5e1',
    backgroundColor: '#ffffff',
  },
  caseToggleBtnActive: {
    backgroundColor: '#dbeafe',
    borderColor: '#93c5fd',
  },
  caseToggleText: {
    fontSize: 12,
    fontWeight: '700',
    color: '#475569',
  },
  caseToggleTextActive: {
    color: '#1d4ed8',
  },
  clearSearchBtn: {
    paddingHorizontal: 6,
    paddingVertical: 4,
  },
  clearSearchText: {
    fontSize: 14,
    fontWeight: '700',
    color: '#64748b',
  },
  searchSummaryStrip: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    backgroundColor: '#fffbeb',
    borderWidth: 1,
    borderColor: '#fde68a',
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
    marginBottom: 10,
  },
  searchSummaryText: {
    fontSize: 12,
    fontWeight: '600',
    color: '#92400e',
  },
  searchSummaryClear: {
    fontSize: 12,
    fontWeight: '700',
    color: '#2563eb',
  },
  banner: { backgroundColor: '#fef3c7', padding: 10 },
  bannerText: { color: '#92400e', fontWeight: '600', textAlign: 'center', fontSize: 13 },
  body: { flex: 1, padding: 14, position: 'relative' },
  notesListContent: { paddingBottom: 84 },
  emptySearchState: {
    backgroundColor: '#ffffff',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#e2e8f0',
    padding: 20,
    alignItems: 'center',
  },
  emptySearchTitle: {
    fontSize: 15,
    fontWeight: '700',
    color: '#0f172a',
    marginBottom: 4,
  },
  emptySearchSubtitle: {
    fontSize: 13,
    color: '#64748b',
    textAlign: 'center',
  },
  card: {
    backgroundColor: '#ffffff',
    padding: 14,
    borderRadius: 12,
    marginBottom: 10,
    borderWidth: 1,
    borderColor: '#e2e8f0',
  },
  cardHeaderRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    gap: 8,
    marginBottom: 4,
  },
  cardTitle: { fontSize: 16, fontWeight: '700', color: '#0f172a', flex: 1 },
  matchCountBadge: {
    backgroundColor: '#fef3c7',
    borderWidth: 1,
    borderColor: '#fcd34d',
    borderRadius: 99,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  matchCountBadgeText: {
    fontSize: 11,
    fontWeight: '700',
    color: '#92400e',
  },
  cardPreview: { fontSize: 14, color: '#475569', lineHeight: 20 },
  searchHighlight: {
    backgroundColor: '#fde047',
    color: '#0f172a',
    fontWeight: '700',
  },
  bottomLeftSearchFab: {
    position: 'absolute',
    left: 16,
    bottom: 16,
    width: 52,
    height: 52,
    borderRadius: 26,
    backgroundColor: '#2563eb',
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#0f172a',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.22,
    shadowRadius: 8,
    elevation: 6,
  },
  sectionBox: {
    backgroundColor: '#ffffff',
    padding: 16,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#e2e8f0',
  },
  sectionTitle: { fontSize: 16, fontWeight: '700', marginBottom: 6, color: '#0f172a' },
  helperText: { fontSize: 12, color: '#475569', marginBottom: 12, lineHeight: 18 },
  fieldLabel: { fontSize: 12, fontWeight: '600', color: '#334155', marginBottom: 4 },
  pathBadge: {
    fontSize: 11,
    color: '#1e40af',
    backgroundColor: '#eff6ff',
    padding: 8,
    borderRadius: 6,
    marginBottom: 10,
  },
  input: {
    borderWidth: 1,
    borderColor: '#cbd5e1',
    borderRadius: 8,
    padding: 10,
    marginBottom: 10,
    fontSize: 14,
  },
  switchRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: 6,
    marginBottom: 4,
  },
  switchLabel: { fontSize: 13, color: '#1e293b', flex: 1, paddingRight: 8 },
  btnRow: {
    flexDirection: 'row',
    gap: 8,
    marginTop: 6,
  },
  primaryBtn: {
    backgroundColor: '#2563eb',
    padding: 11,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  primaryBtnText: { color: '#ffffff', fontWeight: '600', fontSize: 13 },
  secondaryBtn: {
    backgroundColor: '#f1f5f9',
    borderWidth: 1,
    borderColor: '#cbd5e1',
    padding: 11,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  secondaryBtnText: { color: '#0f172a', fontWeight: '600', fontSize: 13 },
  cloudCard: {
    borderTopWidth: 1,
    borderColor: '#e2e8f0',
    paddingTop: 10,
    marginTop: 8,
  },
  cloudTitle: { fontSize: 14, fontWeight: '700', color: '#0f172a' },
  tabBar: {
    flexDirection: 'row',
    borderTopWidth: 1,
    borderColor: '#e2e8f0',
    backgroundColor: '#ffffff',
  },
  tabItem: { flex: 1, paddingVertical: 14, alignItems: 'center' },
  tabText: { fontSize: 12, fontWeight: '600', color: '#64748b' },
  tabTextActive: { color: '#2563eb' },
});

registerRootComponent(App);
