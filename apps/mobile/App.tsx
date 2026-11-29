import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { registerRootComponent } from 'expo';
import { StatusBar } from 'expo-status-bar';
import {
  AppState,
  AppStateStatus,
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
import {
  BackupTargetConfig,
  Note,
  SafeConfig,
  advanceHlcTimestamp,
  changeOrResetSafePin,
  createBackupProvider,
  createNewNote,
  decryptSafeNoteForSession,
  encryptSafeNoteForStorage,
  formatSnoozeRemaining,
  moveNoteToSafe,
  processSnoozeAndTrashLifecycle,
  recordNoteVersionAndCompact,
  removeNoteFromSafe,
  restoreDeletedNote,
  setupSafePin,
  snoozeDeleteNote,
  softDeleteNote,
  unlockSafeSessionWithBiometrics,
  unlockSafeSessionWithPin,
} from '@aoknotes/core';
import { PhoneBiometricKeyringAdapter } from './src/security/biometricAuth';
import { MobileVirtualizedEditor } from './src/components/MobileVirtualizedEditor';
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
  const [pcOnlineStatus, setPcOnlineStatus] = useState<{
    online: boolean;
    details?: string;
  } | null>(null);
  const [busySyncId, setBusySyncId] = useState<string | null>(null);

  const [activeTab, setActiveTab] = useState<MobileTab>('notes');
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

  const saveAndMirrorNotes = useCallback(
    (nextNotes: Note[], customFileSync?: MobileFileSyncConfig) => {
      setNotes(nextNotes);
      notesRef.current = nextNotes;
      void persistMobileNotes(nextNotes, customFileSync ?? fileSyncConfigRef.current);
    },
    []
  );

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
      const report = processSnoozeAndTrashLifecycle(notesRef.current, Date.now());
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
  }, [saveAndMirrorNotes]);

  // 4. Automatic Background Sync with Personal PC while PC Daemon is running on Wi-Fi / LAN
  useEffect(() => {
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
            pcTarget.lastSyncCursor
          );
          if (!cancelled && outcome.result.pulledCount > 0) {
            saveAndMirrorNotes(outcome.mergedNotes);
          }
        } catch {
          // ignore transient LAN hiccup
        }
      }
    };

    void pollPcSync();
    const timer = setInterval(pollPcSync, 12_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [backupTargets, saveAndMirrorNotes]);

  // 5. Decrypt Safe notes when Safe session is unlocked
  useEffect(() => {
    if (!safeSessionKey) {
      setDecryptedSafeMap({});
      return;
    }
    void (async () => {
      const map: Record<string, Note> = {};
      for (const n of notes) {
        if (n.lock.inSafe) {
          try {
            map[n.id] = await decryptSafeNoteForSession(n, safeSessionKey);
          } catch {
            map[n.id] = n;
          }
        }
      }
      setDecryptedSafeMap(map);
    })();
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
        existing.deviceId || 'mobile-local',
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
      const unlocked = await removeNoteFromSafe(note, safeSessionKey);
      saveAndMirrorNotes(notesRef.current.map((n) => (n.id === note.id ? unlocked : n)));
    } else {
      const locked = await moveNoteToSafe(note, safeSessionKey);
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
        target.lastSyncCursor
      );
      updateBackupTarget(target.id, {
        lastSyncedAt: outcome.result.syncedAt,
        lastSyncCursor: outcome.newCursor,
      });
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

  const activeNote = editingNoteId
    ? decryptedSafeMap[editingNoteId] ?? notes.find((n) => n.id === editingNoteId) ?? null
    : null;

  return (
    <SafeAreaProvider>
      <StatusBar style="dark" />
      <GlobalAppSafeShell
        backgroundColor={activeNote ? activeNote.color || '#ffffff' : '#ffffff'}
      >
        {activeNote ? (
          <MobileVirtualizedEditor
            note={activeNote}
            onSaveNote={(id, t, c, exit) => void handleSaveNote(id, t, c, exit)}
            onToggleSafe={(n) => void handleToggleSafe(n)}
            onSnoozeDelete={(n, until) =>
              saveAndMirrorNotes(
                notesRef.current.map((item) =>
                  item.id === n.id ? snoozeDeleteNote(n, until) : item
                )
              )
            }
            onSoftDelete={(n) =>
              saveAndMirrorNotes(
                notesRef.current.map((item) =>
                  item.id === n.id ? softDeleteNote(n) : item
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
                    deviceId: 'mobile-local',
                  });
                  saveAndMirrorNotes([created, ...notesRef.current]);
                  setEditingNoteId(created.id);
                }}
              >
                <Text style={styles.newBtnText}>+ New Note</Text>
              </TouchableOpacity>
            </View>

            {bannerMsg && (
              <TouchableOpacity style={styles.banner} onPress={() => setBannerMsg(null)}>
                <Text style={styles.bannerText}>{bannerMsg}</Text>
              </TouchableOpacity>
            )}

            <View style={styles.body}>
              {activeTab === 'notes' && (
                <FlatList
                  data={notes.filter((n) => n.status === 'active' && !n.lock.inSafe)}
                  keyExtractor={(item) => item.id}
                  renderItem={({ item }) => (
                    <TouchableOpacity
                      style={[styles.card, { backgroundColor: item.color || '#ffffff' }]}
                      onPress={() => setEditingNoteId(item.id)}
                    >
                      <Text style={styles.cardTitle}>{item.title || 'Untitled'}</Text>
                      <Text style={styles.cardPreview} numberOfLines={3}>
                        {item.content || 'Empty note'}
                      </Text>
                    </TouchableOpacity>
                  )}
                />
              )}

              {activeTab === 'safe' && (
                <View style={styles.sectionBox}>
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
                          const { config, sessionMasterKey } = await setupSafePin(
                            newPinInput,
                            {
                              enableBiometrics: true,
                              biometricAdapter,
                            }
                          );
                          setSafeConfig(config);
                          await saveMobileMeta('safeConfig', config);
                          setSafeSessionKey(sessionMasterKey);
                          setNewPinInput('');
                          if (pendingNoteToLock) {
                            const locked = await moveNoteToSafe(
                              pendingNoteToLock,
                              sessionMasterKey
                            );
                            saveAndMirrorNotes(
                              notesRef.current.map((n) =>
                                n.id === locked.id ? locked : n
                              )
                            );
                            setPendingNoteToLock(null);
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
                          const { sessionMasterKey } = await unlockSafeSessionWithPin(
                            pinInput,
                            safeConfig
                          );
                          setSafeSessionKey(sessionMasterKey);
                          setPinInput('');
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
                          const { sessionMasterKey } =
                            await unlockSafeSessionWithBiometrics(
                              safeConfig,
                              biometricAdapter
                            );
                          setSafeSessionKey(sessionMasterKey);
                        }}
                      >
                        <Text style={styles.primaryBtnText}>
                          Unlock with Phone Biometrics
                        </Text>
                      </TouchableOpacity>
                    </View>
                  ) : (
                    <FlatList
                      data={notes
                        .filter((n) => n.status === 'active' && n.lock.inSafe)
                        .map((n) => decryptedSafeMap[n.id] ?? n)}
                      keyExtractor={(item) => item.id}
                      renderItem={({ item }) => (
                        <TouchableOpacity
                          style={styles.card}
                          onPress={() => setEditingNoteId(item.id)}
                        >
                          <Text style={styles.cardTitle}>
                            🔒 {item.title || 'Safe Note'}
                          </Text>
                          <Text style={styles.cardPreview} numberOfLines={3}>
                            {item.content}
                          </Text>
                        </TouchableOpacity>
                      )}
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
                      <TouchableOpacity
                        onPress={() =>
                          saveAndMirrorNotes(
                            notesRef.current.map((n) =>
                              n.id === item.id ? restoreDeletedNote(n) : n
                            )
                          )
                        }
                      >
                        <Text
                          style={{ color: '#2563eb', fontWeight: '600', marginTop: 6 }}
                        >
                          Restore Note Now
                        </Text>
                      </TouchableOpacity>
                    </View>
                  )}
                />
              )}

              {activeTab === 'settings' && (
                <ScrollView
                  showsVerticalScrollIndicator={false}
                  contentContainerStyle={{ paddingBottom: 24, gap: 14 }}
                >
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

                  {/* 4. Safe PIN Reset */}
                  <View style={styles.sectionBox}>
                    <Text style={styles.sectionTitle}>🔒 Reset or Change Safe PIN</Text>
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
                        setBannerMsg('Safe PIN updated in Settings!');
                      }}
                    >
                      <Text style={styles.primaryBtnText}>Save New Safe PIN</Text>
                    </TouchableOpacity>
                  </View>
                </ScrollView>
              )}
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
  banner: { backgroundColor: '#fef3c7', padding: 10 },
  bannerText: { color: '#92400e', fontWeight: '600', textAlign: 'center', fontSize: 13 },
  body: { flex: 1, padding: 14 },
  card: {
    backgroundColor: '#ffffff',
    padding: 14,
    borderRadius: 12,
    marginBottom: 10,
    borderWidth: 1,
    borderColor: '#e2e8f0',
  },
  cardTitle: { fontSize: 16, fontWeight: '700', marginBottom: 4 },
  cardPreview: { fontSize: 14, color: '#475569' },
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
