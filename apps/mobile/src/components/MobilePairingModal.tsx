import React, { useEffect, useMemo, useState } from 'react';
import {
  Modal,
  Platform,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { CameraView, CameraViewProps, useCameraPermissions } from 'expo-camera';

const QrCameraView = CameraView as unknown as React.ComponentType<CameraViewProps>;
import {
  BackupTargetConfig,
  DeviceProfile,
  Note,
  PersonalPcSyncProvider,
  SafeConfig,
  VaultIdentity,
  computeSafeKeyFingerprint,
  createEncryptedPairingOffer,
  decodeVaultRecoveryKey,
  decryptPairingOffer,
  encodePairingQrPayload,
  encodeVaultRecoveryKey,
  exportRawMasterKey,
  formatHumanPairingCode,
  formatKeyFingerprint,
  generatePairingSecret,
  generateQrMatrix,
  importRawMasterKey,
  parsePairingInput,
  reencryptSafeNotesWithNewMasterKey,
  unlockSafeSessionWithPin,
  wrapExistingMasterKeyWithPin,
} from '@aoknotes/core';
import { PhoneBiometricKeyringAdapter } from '../security/biometricAuth';
import { archiveUnmergedSafeNotesLocally } from '../storage/hybridStorage';

interface MobilePairingModalProps {
  visible: boolean;
  initialTab?: 'join' | 'pair' | 'recovery';
  vaultIdentity: VaultIdentity;
  deviceProfile: DeviceProfile;
  pcTarget: BackupTargetConfig;
  safeConfig: SafeConfig;
  safeSessionKey: CryptoKey | null;
  notes: Note[];
  folderName: string;
  biometricAdapter: PhoneBiometricKeyringAdapter;
  onCompletePairingJoin: (params: {
    nextVaultIdentity: VaultIdentity;
    nextSafeConfig?: SafeConfig;
    nextSessionMasterKey?: CryptoKey;
    nextNotes?: Note[];
    pcEndpointUrl?: string;
    lanPairingToken?: string;
  }) => Promise<void>;
  onClose: () => void;
  onNotify: (msg: string) => void;
}

const MobileQrCodeView: React.FC<{ value: string; size?: number }> = ({
  value,
  size = 180,
}) => {
  const matrix = useMemo(() => {
    try {
      return generateQrMatrix(value);
    } catch {
      return null;
    }
  }, [value]);

  if (!matrix) {
    return (
      <View style={[styles.qrFallbackBox, { width: size, height: size }]}>
        <Text style={styles.helperText}>Payload too large for QR</Text>
      </View>
    );
  }

  const quiet = 2;
  const totalModules = matrix.size + quiet * 2;
  const cellSize = Math.floor(size / totalModules);
  const actualSize = cellSize * totalModules;
  const pad = quiet * cellSize;

  return (
    <View
      style={[
        styles.qrContainer,
        {
          width: actualSize,
          height: actualSize,
          padding: pad,
        },
      ]}
    >
      {matrix.modules.map((row, r) => (
        <View key={r} style={{ flexDirection: 'row', height: cellSize }}>
          {row.map((dark, c) => (
            <View
              key={c}
              style={{
                width: cellSize,
                height: cellSize,
                backgroundColor: dark ? '#0f172a' : '#ffffff',
              }}
            />
          ))}
        </View>
      ))}
    </View>
  );
};

interface PendingJoinedVault {
  vaultId: string;
  vaultName: string;
  rawSafeMasterKeyBase64?: string;
  safeKeyFingerprint?: string;
  daemonUrl?: string;
  lanPairingToken?: string;
}

export const MobilePairingModal: React.FC<MobilePairingModalProps> = ({
  visible,
  initialTab = 'join',
  vaultIdentity,
  deviceProfile,
  pcTarget,
  safeConfig,
  safeSessionKey,
  notes,
  folderName,
  biometricAdapter,
  onCompletePairingJoin,
  onClose,
  onNotify,
}) => {
  const [activeTab, setActiveTab] = useState<'join' | 'pair' | 'recovery'>(initialTab);
  const [cameraPermission, requestCameraPermission] = useCameraPermissions();
  const [showScanner, setShowScanner] = useState(false);
  const [scanLocked, setScanLocked] = useState(false);

  // Join tab state
  const [joinMethod, setJoinMethod] = useState<'code' | 'recovery'>('code');
  const [pairingInput, setPairingInput] = useState('');
  const [fallbackDaemonUrl, setFallbackDaemonUrl] = useState(pcTarget.endpointUrl);
  const [recoveryInput, setRecoveryInput] = useState('');
  const [joinBusy, setJoinBusy] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [pendingJoin, setPendingJoin] = useState<PendingJoinedVault | null>(null);

  // Local phone PIN setup + dual-Safe conflict handling
  const [newLocalPin, setNewLocalPin] = useState('');
  const [confirmLocalPin, setConfirmLocalPin] = useState('');
  const [enableBiometrics, setEnableBiometrics] = useState(true);
  const [conflictChoice, setConflictChoice] = useState<'merge' | 'archive'>('merge');
  const [oldLocalPin, setOldLocalPin] = useState('');

  // Pair another device tab state
  const [offerBusy, setOfferBusy] = useState(false);
  const [offerError, setOfferError] = useState<string | null>(null);
  const [activeOffer, setActiveOffer] = useState<{
    qrUri: string;
    shortCode: string;
    pairingSecret: string;
    daemonUrl: string;
    expiresAt: number;
  } | null>(null);
  const [remainingSecs, setRemainingSecs] = useState(0);

  // Recovery tab state
  const [revealedRecoveryKey, setRevealedRecoveryKey] = useState<string | null>(null);
  const [revealError, setRevealError] = useState<string | null>(null);

  useEffect(() => {
    if (visible) {
      setActiveTab(initialTab);
      setFallbackDaemonUrl(pcTarget.endpointUrl);
      setShowScanner(false);
      setScanLocked(false);
      setJoinError(null);
      setOfferError(null);
      setRevealError(null);
    }
  }, [visible, initialTab, pcTarget.endpointUrl]);

  useEffect(() => {
    if (!activeOffer) return;
    const tick = () => {
      const secs = Math.max(0, Math.ceil((activeOffer.expiresAt - Date.now()) / 1000));
      setRemainingSecs(secs);
      if (secs === 0) {
        setActiveOffer(null);
      }
    };
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [activeOffer]);

  const localSafeNotesCount = useMemo(
    () => notes.filter((n) => n.lock.inSafe && n.status !== 'deleted').length,
    [notes]
  );

  const hasSafeKeyConflict = Boolean(
    pendingJoin?.rawSafeMasterKeyBase64 &&
      safeConfig.isConfigured &&
      localSafeNotesCount > 0 &&
      safeConfig.safeKeyFingerprint !== pendingJoin.safeKeyFingerprint
  );

  const copyValue = async (label: string, value: string) => {
    await Clipboard.setStringAsync(value);
    onNotify(`📋 Copied ${label} to clipboard!`);
  };

  const handleOpenCameraScanner = async () => {
    setJoinError(null);
    if (Platform.OS === 'web') {
      setJoinError('Camera QR scanning is available on iOS & Android — paste the text pairing code below on Web.');
      return;
    }
    if (!cameraPermission?.granted) {
      const result = await requestCameraPermission();
      if (!result.granted) {
        setJoinError(
          'Camera permission was denied. You can still paste or type the text Pairing Code below.'
        );
        return;
      }
    }
    setScanLocked(false);
    setShowScanner(true);
  };

  const verifyPairingCodeOrUri = async (rawText: string) => {
    setJoinError(null);
    setJoinBusy(true);
    try {
      const parsed = parsePairingInput(rawText, fallbackDaemonUrl);
      const provider = new PersonalPcSyncProvider({
        ...pcTarget,
        endpointUrl: parsed.daemonUrl,
      });
      const encryptedOffer = await provider.claimPairingOffer(parsed.shortCode);
      const decrypted = await decryptPairingOffer(encryptedOffer, parsed.pairingSecret);

      setPendingJoin({
        vaultId: decrypted.vaultId,
        vaultName: decrypted.vaultName || 'My AOKnotes Vault',
        rawSafeMasterKeyBase64: decrypted.rawSafeMasterKeyBase64,
        safeKeyFingerprint: decrypted.safeKeyFingerprint,
        daemonUrl: parsed.daemonUrl,
        lanPairingToken: decrypted.lanPairingToken,
      });
    } catch (err) {
      setJoinError(err instanceof Error ? err.message : 'Unable to claim or decrypt pairing code.');
    } finally {
      setJoinBusy(false);
    }
  };

  const handleQrScanned = ({ data }: { data: string }) => {
    if (scanLocked) return;
    setScanLocked(true);
    setShowScanner(false);
    setPairingInput(data);
    void verifyPairingCodeOrUri(data);
  };

  const handleVerifyManualJoin = async () => {
    if (joinMethod === 'code') {
      await verifyPairingCodeOrUri(pairingInput);
      return;
    }

    setJoinError(null);
    setJoinBusy(true);
    try {
      const decoded = decodeVaultRecoveryKey(recoveryInput);
      setPendingJoin({
        vaultId: decoded.vaultId,
        vaultName: vaultIdentity.vaultName || 'Recovered AOKnotes Vault',
        rawSafeMasterKeyBase64: decoded.rawMasterKeyBase64,
        safeKeyFingerprint: decoded.safeKeyFingerprint,
        daemonUrl: fallbackDaemonUrl.trim() || pcTarget.endpointUrl,
      });
    } catch (err) {
      setJoinError(err instanceof Error ? err.message : 'Invalid Recovery Key.');
    } finally {
      setJoinBusy(false);
    }
  };

  const handleFinalizeJoin = async () => {
    if (!pendingJoin) return;
    setJoinError(null);

    if (pendingJoin.rawSafeMasterKeyBase64) {
      if (newLocalPin.trim().length < 4) {
        setJoinError('Choose a local Safe PIN of at least 4 characters for this phone.');
        return;
      }
      if (newLocalPin !== confirmLocalPin) {
        setJoinError('Local Safe PIN confirmation does not match.');
        return;
      }
    }

    setJoinBusy(true);
    try {
      let nextSafeConfig: SafeConfig | undefined;
      let nextSessionMasterKey: CryptoKey | undefined;
      let nextNotes: Note[] | undefined;

      if (pendingJoin.rawSafeMasterKeyBase64) {
        const newMasterKey = await importRawMasterKey(pendingJoin.rawSafeMasterKeyBase64);

        if (hasSafeKeyConflict) {
          if (conflictChoice === 'merge') {
            let oldKey = safeSessionKey;
            if (!oldKey) {
              if (!oldLocalPin.trim()) {
                setJoinError(
                  'Enter this phone’s old Safe PIN once to merge & re-encrypt your local Safe notes.'
                );
                setJoinBusy(false);
                return;
              }
              const unlocked = await unlockSafeSessionWithPin(oldLocalPin, safeConfig);
              oldKey = unlocked.sessionMasterKey;
            }
            const migrated = await reencryptSafeNotesWithNewMasterKey(
              notes,
              oldKey,
              newMasterKey,
              deviceProfile.deviceId
            );
            nextNotes = migrated.notes;
          } else {
            const oldSafeNotes = notes.filter((n) => n.lock.inSafe && n.status !== 'deleted');
            await archiveUnmergedSafeNotesLocally(
              oldSafeNotes,
              safeConfig.safeKeyFingerprint,
              folderName
            );
            nextNotes = notes.filter((n) => !n.lock.inSafe);
          }
        }

        const wrapped = await wrapExistingMasterKeyWithPin(
          pendingJoin.rawSafeMasterKeyBase64,
          newLocalPin,
          {
            enableBiometrics,
            biometricAdapter,
          }
        );
        nextSafeConfig = wrapped.config;
        nextSessionMasterKey = wrapped.sessionMasterKey;
      }

      const nextVaultIdentity: VaultIdentity = {
        vaultId: pendingJoin.vaultId,
        vaultName: pendingJoin.vaultName,
        createdAt: Date.now(),
        safeKeyFingerprint:
          nextSafeConfig?.safeKeyFingerprint ?? pendingJoin.safeKeyFingerprint,
        pairedDevices: [deviceProfile],
      };

      await onCompletePairingJoin({
        nextVaultIdentity,
        nextSafeConfig,
        nextSessionMasterKey,
        nextNotes,
        pcEndpointUrl: pendingJoin.daemonUrl,
        lanPairingToken: pendingJoin.lanPairingToken,
      });

      setPendingJoin(null);
      setNewLocalPin('');
      setConfirmLocalPin('');
      setOldLocalPin('');
      onClose();
    } catch (err) {
      setJoinError(err instanceof Error ? err.message : 'Could not complete device pairing.');
    } finally {
      setJoinBusy(false);
    }
  };

  const handleGenerateOffer = async () => {
    setOfferError(null);
    if (safeConfig.isConfigured && !safeSessionKey) {
      setOfferError(
        'Unlock your Safe first so this phone can securely transfer your Safe Master Key in the encrypted pairing code.'
      );
      return;
    }

    setOfferBusy(true);
    try {
      const provider = new PersonalPcSyncProvider(pcTarget);
      const status = await provider.testConnection();
      if (!status.online) {
        throw new Error('Personal PC daemon is offline. Check PC LAN URL in Settings.');
      }

      let rawSafeMasterKeyBase64: string | undefined;
      let safeKeyFingerprint = safeConfig.safeKeyFingerprint;
      if (safeSessionKey) {
        rawSafeMasterKeyBase64 = await exportRawMasterKey(safeSessionKey);
        safeKeyFingerprint = computeSafeKeyFingerprint(rawSafeMasterKeyBase64);
      }

      const pairingSecret = generatePairingSecret();
      const offer = await createEncryptedPairingOffer(
        {
          vaultId: vaultIdentity.vaultId,
          vaultName: vaultIdentity.vaultName,
          rawSafeMasterKeyBase64,
          safeKeyFingerprint,
          lanPairingToken: pcTarget.pairingTokenOrApiKey || undefined,
        },
        pairingSecret
      );

      const registered = await provider.createPairingOffer(offer);
      const daemonUrl = pcTarget.endpointUrl.trim().replace(/\/+$/, '');
      const qrUri = encodePairingQrPayload({
        daemonUrl,
        shortCode: registered.shortCode,
        pairingSecret,
      });

      setActiveOffer({
        qrUri,
        shortCode: registered.shortCode,
        pairingSecret,
        daemonUrl,
        expiresAt: registered.expiresAt,
      });
    } catch (err) {
      setOfferError(err instanceof Error ? err.message : 'Failed to create pairing offer.');
    } finally {
      setOfferBusy(false);
    }
  };

  const handleRevealRecovery = async () => {
    setRevealError(null);
    if (!safeConfig.isConfigured || !safeSessionKey) {
      setRevealError('Unlock your Safe first to reveal your Offline Recovery Key.');
      return;
    }
    try {
      const rawKey = await exportRawMasterKey(safeSessionKey);
      setRevealedRecoveryKey(encodeVaultRecoveryKey(vaultIdentity.vaultId, rawKey));
    } catch (err) {
      setRevealError(err instanceof Error ? err.message : 'Failed to export Recovery Key.');
    }
  };

  const handleModalBack = () => {
    if (showScanner) {
      setShowScanner(false);
      return;
    }
    if (pendingJoin) {
      setPendingJoin(null);
      setJoinError(null);
      return;
    }
    onClose();
  };

  return (
    <Modal visible={visible} animationType="slide" presentationStyle="pageSheet" onRequestClose={handleModalBack}>
      <View style={styles.modalShell}>
        <View style={styles.modalHeader}>
          <View style={{ flex: 1 }}>
            <Text style={styles.modalTitle}>🔗 Vault Identity &amp; Device Pairing</Text>
            <Text style={styles.modalSub}>
              Local-first sync • Shared Safe key, independent PIN on every device
            </Text>
          </View>
          <TouchableOpacity style={styles.closeBtn} onPress={onClose}>
            <Text style={styles.closeBtnText}>Done</Text>
          </TouchableOpacity>
        </View>

        <View style={styles.tabStrip}>
          {(
            [
              { id: 'join', label: 'Scan / Join' },
              { id: 'pair', label: 'Pair Device' },
              { id: 'recovery', label: 'Recovery Key' },
            ] as const
          ).map((t) => (
            <TouchableOpacity
              key={t.id}
              style={[styles.tabPill, activeTab === t.id && styles.tabPillActive]}
              onPress={() => setActiveTab(t.id)}
            >
              <Text style={[styles.tabPillText, activeTab === t.id && styles.tabPillTextActive]}>
                {t.label}
              </Text>
            </TouchableOpacity>
          ))}
        </View>

        <ScrollView contentContainerStyle={styles.scrollContent} keyboardShouldPersistTaps="handled">
          {/* TAB 1: SCAN QR / JOIN EXISTING VAULT */}
          {activeTab === 'join' && (
            <View style={styles.card}>
              {!pendingJoin ? (
                <>
                  <Text style={styles.cardTitle}>Connect This Phone to an Existing Vault</Text>
                  <Text style={styles.helperText}>
                    Scan the QR code from your Web browser or another phone to connect to your
                    Personal PC Daemon and import your Safe Master Key—then set a separate local
                    Safe PIN just for this phone.
                  </Text>

                  {showScanner ? (
                    <View style={styles.cameraContainer}>
                      <QrCameraView
                        style={styles.cameraPreview}
                        facing="back"
                        barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
                        onBarcodeScanned={handleQrScanned}
                      />
                      <TouchableOpacity
                        style={[styles.secondaryBtn, { marginTop: 10 }]}
                        onPress={() => setShowScanner(false)}
                      >
                        <Text style={styles.secondaryBtnText}>Close Camera</Text>
                      </TouchableOpacity>
                    </View>
                  ) : (
                    <TouchableOpacity
                      style={[styles.primaryBtn, { marginBottom: 12 }]}
                      onPress={() => void handleOpenCameraScanner()}
                    >
                      <Text style={styles.primaryBtnText}>📷 Scan QR Code with Camera</Text>
                    </TouchableOpacity>
                  )}

                  <View style={styles.modeRow}>
                    <TouchableOpacity
                      style={[
                        styles.modeChip,
                        joinMethod === 'code' && styles.modeChipActive,
                      ]}
                      onPress={() => setJoinMethod('code')}
                    >
                      <Text
                        style={[
                          styles.modeChipText,
                          joinMethod === 'code' && styles.modeChipTextActive,
                        ]}
                      >
                        Text Pairing Code
                      </Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={[
                        styles.modeChip,
                        joinMethod === 'recovery' && styles.modeChipActive,
                      ]}
                      onPress={() => setJoinMethod('recovery')}
                    >
                      <Text
                        style={[
                          styles.modeChipText,
                          joinMethod === 'recovery' && styles.modeChipTextActive,
                        ]}
                      >
                        Offline Recovery Key
                      </Text>
                    </TouchableOpacity>
                  </View>

                  {joinMethod === 'code' ? (
                    <>
                      <Text style={styles.fieldLabel}>
                        Paste `aokpair://...` Link or `Code / Secret`
                      </Text>
                      <TextInput
                        style={styles.input}
                        autoCapitalize="none"
                        autoCorrect={false}
                        placeholder="aokpair://v1?... or 7K4P-9M2X / K7P2-..."
                        value={pairingInput}
                        onChangeText={setPairingInput}
                      />
                      <Text style={styles.fieldLabel}>
                        PC LAN URL (needed only if typing short Code / Secret)
                      </Text>
                      <TextInput
                        style={styles.input}
                        autoCapitalize="none"
                        autoCorrect={false}
                        placeholder="http://192.168.1.100:4545"
                        value={fallbackDaemonUrl}
                        onChangeText={setFallbackDaemonUrl}
                      />
                    </>
                  ) : (
                    <>
                      <Text style={styles.fieldLabel}>Offline Vault Recovery Key (`AOK1-...`)</Text>
                      <TextInput
                        style={styles.input}
                        autoCapitalize="characters"
                        autoCorrect={false}
                        placeholder="AOK1-XXXX-XXXX-..."
                        value={recoveryInput}
                        onChangeText={setRecoveryInput}
                      />
                      <Text style={styles.fieldLabel}>Personal PC LAN URL (optional)</Text>
                      <TextInput
                        style={styles.input}
                        autoCapitalize="none"
                        autoCorrect={false}
                        placeholder="http://192.168.1.100:4545"
                        value={fallbackDaemonUrl}
                        onChangeText={setFallbackDaemonUrl}
                      />
                    </>
                  )}

                  {joinError && <Text style={styles.errorText}>⚠️ {joinError}</Text>}

                  <TouchableOpacity
                    style={styles.primaryBtn}
                    disabled={joinBusy}
                    onPress={() => void handleVerifyManualJoin()}
                  >
                    <Text style={styles.primaryBtnText}>
                      {joinBusy ? 'Verifying...' : 'Continue to Phone PIN Setup'}
                    </Text>
                  </TouchableOpacity>
                </>
              ) : (
                <>
                  <Text style={styles.successText}>
                    ✅ Verified Vault {pendingJoin.vaultId}
                    {pendingJoin.safeKeyFingerprint
                      ? ` • Safe Key ID: ${formatKeyFingerprint(pendingJoin.safeKeyFingerprint)}`
                      : ''}
                  </Text>

                  {hasSafeKeyConflict && (
                    <View style={styles.warningBox}>
                      <Text style={styles.warningTitle}>
                        ⚠️ This phone already has {localSafeNotesCount} Safe note(s) under a
                        different Safe key
                      </Text>
                      <View style={styles.modeRow}>
                        <TouchableOpacity
                          style={[
                            styles.modeChip,
                            conflictChoice === 'merge' && styles.modeChipActive,
                          ]}
                          onPress={() => setConflictChoice('merge')}
                        >
                          <Text
                            style={[
                              styles.modeChipText,
                              conflictChoice === 'merge' && styles.modeChipTextActive,
                            ]}
                          >
                            Merge &amp; Re-encrypt
                          </Text>
                        </TouchableOpacity>
                        <TouchableOpacity
                          style={[
                            styles.modeChip,
                            conflictChoice === 'archive' && styles.modeChipActive,
                          ]}
                          onPress={() => setConflictChoice('archive')}
                        >
                          <Text
                            style={[
                              styles.modeChipText,
                              conflictChoice === 'archive' && styles.modeChipTextActive,
                            ]}
                          >
                            Archive Old &amp; Switch
                          </Text>
                        </TouchableOpacity>
                      </View>
                      {conflictChoice === 'merge' && !safeSessionKey && (
                        <>
                          <Text style={styles.fieldLabel}>
                            Enter this phone&apos;s previous Safe PIN once to merge
                          </Text>
                          <TextInput
                            style={styles.input}
                            secureTextEntry
                            placeholder="Old phone Safe PIN..."
                            value={oldLocalPin}
                            onChangeText={setOldLocalPin}
                          />
                        </>
                      )}
                    </View>
                  )}

                  {pendingJoin.rawSafeMasterKeyBase64 && (
                    <>
                      <Text style={styles.cardTitle}>Set This Phone&apos;s Local Safe PIN</Text>
                      <Text style={styles.helperText}>
                        This PIN stays strictly on this phone—it does not need to match your
                        computer&apos;s PIN.
                      </Text>
                      <TextInput
                        style={styles.input}
                        secureTextEntry
                        placeholder="New local Safe PIN (4+ chars)..."
                        value={newLocalPin}
                        onChangeText={setNewLocalPin}
                      />
                      <TextInput
                        style={styles.input}
                        secureTextEntry
                        placeholder="Confirm local Safe PIN..."
                        value={confirmLocalPin}
                        onChangeText={setConfirmLocalPin}
                      />
                      <View style={styles.switchRow}>
                        <Text style={styles.switchLabel}>Enable Phone Biometrics (FaceID/TouchID)</Text>
                        <Switch value={enableBiometrics} onValueChange={setEnableBiometrics} />
                      </View>
                    </>
                  )}

                  {joinError && <Text style={styles.errorText}>⚠️ {joinError}</Text>}

                  <View style={styles.btnRow}>
                    <TouchableOpacity
                      style={[styles.secondaryBtn, { flex: 1 }]}
                      onPress={() => {
                        setPendingJoin(null);
                        setJoinError(null);
                      }}
                    >
                      <Text style={styles.secondaryBtnText}>Back</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={[styles.primaryBtn, { flex: 2 }]}
                      disabled={joinBusy}
                      onPress={() => void handleFinalizeJoin()}
                    >
                      <Text style={styles.primaryBtnText}>
                        {joinBusy ? 'Linking...' : 'Finish Pairing & Sync'}
                      </Text>
                    </TouchableOpacity>
                  </View>
                </>
              )}
            </View>
          )}

          {/* TAB 2: PAIR ANOTHER DEVICE */}
          {activeTab === 'pair' && (
            <View style={styles.card}>
              <Text style={styles.cardTitle}>Pair Web Browser or Another Phone</Text>
              <Text style={styles.helperText}>
                Creates a 5-minute single-use encrypted pairing code on your Personal PC Daemon.
                Scan the QR code or copy the text code into your Web browser.
              </Text>

              {!activeOffer ? (
                <>
                  {offerError && <Text style={styles.errorText}>⚠️ {offerError}</Text>}
                  <TouchableOpacity
                    style={styles.primaryBtn}
                    disabled={offerBusy}
                    onPress={() => void handleGenerateOffer()}
                  >
                    <Text style={styles.primaryBtnText}>
                      {offerBusy ? 'Generating Encrypted Offer...' : 'Generate QR & Text Pairing Code'}
                    </Text>
                  </TouchableOpacity>
                </>
              ) : (
                <View style={{ alignItems: 'center', gap: 10 }}>
                  <MobileQrCodeView value={activeOffer.qrUri} size={196} />
                  <Text style={styles.timerBadge}>
                    Expires in {Math.floor(remainingSecs / 60)}:
                    {String(remainingSecs % 60).padStart(2, '0')} • Single-use
                  </Text>

                  <View style={styles.codeBox}>
                    <Text style={styles.fieldLabel}>Text Pairing Code (for Web or manual typing)</Text>
                    <Text selectable style={styles.codeValue}>
                      {formatHumanPairingCode(activeOffer.shortCode, activeOffer.pairingSecret)}
                    </Text>
                    <TouchableOpacity
                      style={styles.secondaryBtn}
                      onPress={() =>
                        void copyValue(
                          'Pairing Code',
                          formatHumanPairingCode(activeOffer.shortCode, activeOffer.pairingSecret)
                        )
                      }
                    >
                      <Text style={styles.secondaryBtnText}>Copy Pairing Code</Text>
                    </TouchableOpacity>
                  </View>

                  <View style={styles.codeBox}>
                    <Text style={styles.fieldLabel}>Full Pairing Link (`aokpair://...`)</Text>
                    <Text selectable style={styles.uriValue}>
                      {activeOffer.qrUri}
                    </Text>
                    <TouchableOpacity
                      style={styles.secondaryBtn}
                      onPress={() => void copyValue('Pairing Link', activeOffer.qrUri)}
                    >
                      <Text style={styles.secondaryBtnText}>Copy Full Link</Text>
                    </TouchableOpacity>
                  </View>
                </View>
              )}
            </View>
          )}

          {/* TAB 3: RECOVERY KEY & PAIRED DEVICES */}
          {activeTab === 'recovery' && (
            <View style={{ gap: 12 }}>
              <View style={styles.card}>
                <Text style={styles.cardTitle}>Vault Identity</Text>
                <Text style={styles.metaLine}>Vault ID: {vaultIdentity.vaultId}</Text>
                <Text style={styles.metaLine}>
                  Safe Key ID: {formatKeyFingerprint(safeConfig.safeKeyFingerprint)}
                </Text>
                <Text style={styles.metaLine}>
                  This Phone: {deviceProfile.deviceName} ({deviceProfile.deviceId})
                </Text>
              </View>

              <View style={styles.card}>
                <Text style={styles.cardTitle}>🔑 Offline Recovery Key</Text>
                <Text style={styles.helperText}>
                  Save this offline to restore your Safe and E2EE cloud backups on any new device,
                  even if no paired device is online.
                </Text>
                {!revealedRecoveryKey ? (
                  <>
                    {revealError && <Text style={styles.errorText}>⚠️ {revealError}</Text>}
                    <TouchableOpacity
                      style={styles.secondaryBtn}
                      onPress={() => void handleRevealRecovery()}
                    >
                      <Text style={styles.secondaryBtnText}>Reveal Offline Recovery Key</Text>
                    </TouchableOpacity>
                  </>
                ) : (
                  <View style={styles.codeBox}>
                    <Text selectable style={styles.uriValue}>
                      {revealedRecoveryKey}
                    </Text>
                    <TouchableOpacity
                      style={styles.primaryBtn}
                      onPress={() => void copyValue('Recovery Key', revealedRecoveryKey)}
                    >
                      <Text style={styles.primaryBtnText}>Copy Recovery Key</Text>
                    </TouchableOpacity>
                  </View>
                )}
              </View>

              <View style={styles.card}>
                <Text style={styles.cardTitle}>
                  Paired Devices ({vaultIdentity.pairedDevices.length})
                </Text>
                {vaultIdentity.pairedDevices.map((d) => (
                  <View key={d.deviceId} style={styles.deviceRow}>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.deviceName}>
                        {d.deviceName}
                        {d.deviceId === deviceProfile.deviceId ? ' (This Phone)' : ''}
                      </Text>
                      <Text style={styles.deviceSub}>
                        {d.platform} • {d.deviceId}
                      </Text>
                    </View>
                    <Text style={styles.deviceSub}>
                      {d.lastSyncedAt
                        ? new Date(d.lastSyncedAt).toLocaleTimeString()
                        : 'Pending'}
                    </Text>
                  </View>
                ))}
              </View>
            </View>
          )}
        </ScrollView>
      </View>
    </Modal>
  );
};

const styles = StyleSheet.create({
  modalShell: { flex: 1, backgroundColor: '#f8fafc' },
  modalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: 16,
    backgroundColor: '#ffffff',
    borderBottomWidth: 1,
    borderColor: '#e2e8f0',
    gap: 10,
  },
  modalTitle: { fontSize: 17, fontWeight: '700', color: '#0f172a' },
  modalSub: { fontSize: 12, color: '#64748b', marginTop: 2 },
  closeBtn: {
    backgroundColor: '#eff6ff',
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 8,
  },
  closeBtnText: { color: '#2563eb', fontWeight: '700', fontSize: 13 },
  tabStrip: {
    flexDirection: 'row',
    padding: 12,
    gap: 8,
    backgroundColor: '#ffffff',
    borderBottomWidth: 1,
    borderColor: '#e2e8f0',
  },
  tabPill: {
    flex: 1,
    paddingVertical: 8,
    borderRadius: 8,
    backgroundColor: '#f1f5f9',
    alignItems: 'center',
  },
  tabPillActive: { backgroundColor: '#2563eb' },
  tabPillText: { fontSize: 12, fontWeight: '700', color: '#475569' },
  tabPillTextActive: { color: '#ffffff' },
  scrollContent: { padding: 14, paddingBottom: 40 },
  card: {
    backgroundColor: '#ffffff',
    borderRadius: 12,
    padding: 14,
    borderWidth: 1,
    borderColor: '#e2e8f0',
  },
  cardTitle: { fontSize: 15, fontWeight: '700', color: '#0f172a', marginBottom: 6 },
  helperText: { fontSize: 12, color: '#475569', lineHeight: 18, marginBottom: 10 },
  fieldLabel: { fontSize: 12, fontWeight: '600', color: '#334155', marginBottom: 4 },
  input: {
    borderWidth: 1,
    borderColor: '#cbd5e1',
    borderRadius: 8,
    padding: 10,
    marginBottom: 10,
    fontSize: 14,
    color: '#0f172a',
    backgroundColor: '#ffffff',
  },
  primaryBtn: {
    backgroundColor: '#2563eb',
    padding: 12,
    borderRadius: 8,
    alignItems: 'center',
  },
  primaryBtnText: { color: '#ffffff', fontWeight: '700', fontSize: 13 },
  secondaryBtn: {
    backgroundColor: '#f1f5f9',
    borderWidth: 1,
    borderColor: '#cbd5e1',
    padding: 10,
    borderRadius: 8,
    alignItems: 'center',
  },
  secondaryBtnText: { color: '#0f172a', fontWeight: '600', fontSize: 13 },
  btnRow: { flexDirection: 'row', gap: 8, marginTop: 8 },
  modeRow: { flexDirection: 'row', gap: 8, marginBottom: 12 },
  modeChip: {
    flex: 1,
    paddingVertical: 7,
    paddingHorizontal: 10,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#cbd5e1',
    backgroundColor: '#f8fafc',
    alignItems: 'center',
  },
  modeChipActive: { backgroundColor: '#dbeafe', borderColor: '#60a5fa' },
  modeChipText: { fontSize: 12, fontWeight: '600', color: '#475569' },
  modeChipTextActive: { color: '#1d4ed8' },
  cameraContainer: { marginBottom: 14 },
  cameraPreview: {
    alignSelf: 'stretch',
    height: 240,
    borderRadius: 12,
    overflow: 'hidden',
  },
  qrContainer: {
    backgroundColor: '#ffffff',
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#cbd5e1',
  },
  qrFallbackBox: {
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: '#cbd5e1',
    borderRadius: 10,
  },
  timerBadge: {
    fontSize: 12,
    fontWeight: '700',
    color: '#92400e',
    backgroundColor: '#fef3c7',
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 99,
  },
  codeBox: {
    width: '100%',
    backgroundColor: '#f8fafc',
    borderWidth: 1,
    borderColor: '#e2e8f0',
    borderRadius: 10,
    padding: 10,
    gap: 8,
  },
  codeValue: { fontSize: 15, fontWeight: '700', color: '#0f172a', letterSpacing: 0.5 },
  uriValue: { fontSize: 12, color: '#1e293b' },
  errorText: { color: '#b91c1c', fontSize: 12, fontWeight: '600', marginBottom: 10 },
  successText: {
    color: '#047857',
    backgroundColor: '#ecfdf5',
    padding: 10,
    borderRadius: 8,
    fontSize: 12,
    fontWeight: '600',
    marginBottom: 12,
  },
  warningBox: {
    backgroundColor: '#fffbeb',
    borderWidth: 1,
    borderColor: '#fcd34d',
    borderRadius: 10,
    padding: 10,
    marginBottom: 12,
  },
  warningTitle: { fontSize: 12, fontWeight: '700', color: '#92400e', marginBottom: 8 },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 10,
  },
  switchLabel: { fontSize: 13, color: '#1e293b', flex: 1, paddingRight: 8 },
  metaLine: { fontSize: 12, color: '#334155', marginBottom: 4 },
  deviceRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 8,
    borderTopWidth: 1,
    borderColor: '#f1f5f9',
  },
  deviceName: { fontSize: 13, fontWeight: '700', color: '#0f172a' },
  deviceSub: { fontSize: 11, color: '#64748b' },
});
