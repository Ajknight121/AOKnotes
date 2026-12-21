import React, { useEffect, useMemo, useState } from 'react';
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
import {
  AlertTriangle,
  Check,
  Copy,
  Fingerprint,
  KeyRound,
  Laptop,
  Link2,
  QrCode,
  Shield,
  Smartphone,
  X,
} from 'lucide-react';
import { WebBiometricKeyringAdapter } from '../security/webBiometrics.js';

interface DevicePairingModalProps {
  vaultIdentity: VaultIdentity;
  deviceProfile: DeviceProfile;
  pcTarget: BackupTargetConfig;
  safeConfig: SafeConfig;
  safeSessionKey: CryptoKey | null;
  notes: Note[];
  biometricAdapter: WebBiometricKeyringAdapter;
  initialTab?: 'pair' | 'join' | 'recovery';
  onCompletePairingJoin: (params: {
    nextVaultIdentity: VaultIdentity;
    nextSafeConfig?: SafeConfig;
    nextSessionMasterKey?: CryptoKey;
    nextNotes?: Note[];
    pcEndpointUrl?: string;
    lanPairingToken?: string;
  }) => Promise<void>;
  onClose: () => void;
  notify: (msg: string) => void;
}

const QrCodeSvg: React.FC<{ value: string; pixelSize?: number }> = ({
  value,
  pixelSize = 188,
}) => {
  const matrix = useMemo(() => {
    try {
      return generateQrMatrix(value);
    } catch {
      return null;
    }
  }, [value]);

  if (!matrix) {
    return <div className="qr-error-box">Payload too large for QR</div>;
  }

  const quiet = 4;
  const viewSize = matrix.size + quiet * 2;
  const rects: React.ReactElement[] = [];
  for (let r = 0; r < matrix.size; r++) {
    for (let c = 0; c < matrix.size; c++) {
      if (matrix.modules[r][c]) {
        rects.push(
          <rect key={`${r}-${c}`} x={c + quiet} y={r + quiet} width={1} height={1} fill="#0f172a" />
        );
      }
    }
  }

  return (
    <svg
      width={pixelSize}
      height={pixelSize}
      viewBox={`0 0 ${viewSize} ${viewSize}`}
      shapeRendering="crispEdges"
      className="qr-code-svg"
      role="img"
      aria-label="Device pairing QR code"
    >
      <rect x={0} y={0} width={viewSize} height={viewSize} fill="#ffffff" />
      {rects}
    </svg>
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

export const DevicePairingModal: React.FC<DevicePairingModalProps> = ({
  vaultIdentity,
  deviceProfile,
  pcTarget,
  safeConfig,
  safeSessionKey,
  notes,
  biometricAdapter,
  initialTab = 'pair',
  onCompletePairingJoin,
  onClose,
  notify,
}) => {
  const [activeTab, setActiveTab] = useState<'pair' | 'join' | 'recovery'>(initialTab);

  // Tab 1: Pair Another Device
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
  const [copiedField, setCopiedField] = useState<string | null>(null);

  // Tab 2: Join Existing Vault
  const [joinMethod, setJoinMethod] = useState<'code' | 'recovery'>('code');
  const [pairingInput, setPairingInput] = useState('');
  const [fallbackDaemonUrl, setFallbackDaemonUrl] = useState(pcTarget.endpointUrl);
  const [recoveryInput, setRecoveryInput] = useState('');
  const [joinBusy, setJoinBusy] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [pendingJoin, setPendingJoin] = useState<PendingJoinedVault | null>(null);

  // Local PIN setup + Dual-Safe conflict handling on Join
  const [newLocalPin, setNewLocalPin] = useState('');
  const [confirmLocalPin, setConfirmLocalPin] = useState('');
  const [enableBiometrics, setEnableBiometrics] = useState(true);
  const [conflictChoice, setConflictChoice] = useState<'merge' | 'archive'>('merge');
  const [oldLocalPin, setOldLocalPin] = useState('');

  // Tab 3: Recovery Key Reveal
  const [revealedRecoveryKey, setRevealedRecoveryKey] = useState<string | null>(null);
  const [revealError, setRevealError] = useState<string | null>(null);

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
    const t = setInterval(tick, 1000);
    return () => clearInterval(t);
  }, [activeOffer]);

  const copyText = async (label: string, text: string) => {
    await navigator.clipboard.writeText(text);
    setCopiedField(label);
    notify(`Copied ${label} to clipboard!`);
    setTimeout(() => setCopiedField(null), 2000);
  };

  const resolveLanEndpointForQr = async (provider: PersonalPcSyncProvider): Promise<string> => {
    const base = pcTarget.endpointUrl.trim().replace(/\/+$/, '');
    try {
      const status = await provider.testConnection();
      if (!status.online) {
        throw new Error('Personal PC daemon is offline. Start `npm run dev:daemon` first.');
      }
      if (
        (base.includes('localhost') || base.includes('127.0.0.1')) &&
        status.lanAddresses &&
        status.lanAddresses.length > 0
      ) {
        const parsed = new URL(base);
        const port = parsed.port || '4545';
        return `${parsed.protocol}//${status.lanAddresses[0]}:${port}`;
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes('offline')) {
        throw err;
      }
    }
    return base;
  };

  const handleGeneratePairingOffer = async () => {
    setOfferError(null);
    if (safeConfig.isConfigured && !safeSessionKey) {
      setOfferError(
        'Unlock your Safe first so this device can securely transfer your Safe Master Key in the encrypted pairing offer.'
      );
      return;
    }

    setOfferBusy(true);
    try {
      const provider = new PersonalPcSyncProvider(pcTarget);
      const qrDaemonUrl = await resolveLanEndpointForQr(provider);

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
      const qrUri = encodePairingQrPayload({
        daemonUrl: qrDaemonUrl,
        shortCode: registered.shortCode,
        pairingSecret,
      });

      setActiveOffer({
        qrUri,
        shortCode: registered.shortCode,
        pairingSecret,
        daemonUrl: qrDaemonUrl,
        expiresAt: registered.expiresAt,
      });
    } catch (err) {
      setOfferError(
        err instanceof Error ? err.message : 'Failed to generate pairing offer on PC Daemon.'
      );
    } finally {
      setOfferBusy(false);
    }
  };

  const handleVerifyJoinInput = async (e: React.FormEvent) => {
    e.preventDefault();
    setJoinError(null);
    setJoinBusy(true);

    try {
      if (joinMethod === 'code') {
        const parsed = parsePairingInput(pairingInput, fallbackDaemonUrl);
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
      } else {
        const decoded = decodeVaultRecoveryKey(recoveryInput);
        setPendingJoin({
          vaultId: decoded.vaultId,
          vaultName: vaultIdentity.vaultName || 'Recovered AOKnotes Vault',
          rawSafeMasterKeyBase64: decoded.rawMasterKeyBase64,
          safeKeyFingerprint: decoded.safeKeyFingerprint,
          daemonUrl: fallbackDaemonUrl.trim() || pcTarget.endpointUrl,
        });
      }
    } catch (err) {
      setJoinError(err instanceof Error ? err.message : 'Unable to verify pairing credentials.');
    } finally {
      setJoinBusy(false);
    }
  };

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

  const downloadUnmergedSafeBackup = (localSafeNotes: Note[]) => {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const blob = new Blob(
      [
        JSON.stringify(
          {
            schema: 'aoknotes-unmerged-safe-backup-v1',
            archivedAt: Date.now(),
            oldSafeKeyFingerprint: safeConfig.safeKeyFingerprint,
            notes: localSafeNotes,
          },
          null,
          2
        ),
      ],
      { type: 'application/json;charset=utf-8' }
    );
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `unmerged-safe-backup-${stamp}.aok.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleFinalizeJoin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pendingJoin) return;
    setJoinError(null);

    if (pendingJoin.rawSafeMasterKeyBase64) {
      if (newLocalPin.trim().length < 4) {
        setJoinError('Set a local Safe PIN of at least 4 characters for this browser.');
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
                  'Enter this browser’s previous Safe PIN to merge & re-encrypt your local Safe notes.'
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
            downloadUnmergedSafeBackup(oldSafeNotes);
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

      onClose();
    } catch (err) {
      setJoinError(err instanceof Error ? err.message : 'Failed to complete device pairing.');
    } finally {
      setJoinBusy(false);
    }
  };

  const handleRevealRecoveryKey = async () => {
    setRevealError(null);
    if (!safeConfig.isConfigured || !safeSessionKey) {
      setRevealError('Unlock your Safe first to generate and view your Offline Recovery Key.');
      return;
    }
    try {
      const rawKey = await exportRawMasterKey(safeSessionKey);
      const code = encodeVaultRecoveryKey(vaultIdentity.vaultId, rawKey);
      setRevealedRecoveryKey(code);
    } catch (err) {
      setRevealError(err instanceof Error ? err.message : 'Could not export Recovery Key.');
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="dialog-card pairing-modal" onClick={(e) => e.stopPropagation()}>
        <div className="dialog-header">
          <div className="dialog-title">
            <Link2 size={20} />
            <div>
              <h3>Vault Identity & Device Pairing</h3>
              <p>
                Zero-account local sync. Paired devices share one 256-bit Safe Master Key while each
                device keeps its own independent local Safe PIN.
              </p>
            </div>
          </div>
          <button type="button" className="icon-btn" onClick={onClose}>
            <X size={18} />
          </button>
        </div>

        <div className="pairing-tabs">
          <button
            type="button"
            className={`pairing-tab-btn ${activeTab === 'pair' ? 'active' : ''}`}
            onClick={() => setActiveTab('pair')}
          >
            <QrCode size={15} /> Pair Another Device
          </button>
          <button
            type="button"
            className={`pairing-tab-btn ${activeTab === 'join' ? 'active' : ''}`}
            onClick={() => setActiveTab('join')}
          >
            <Smartphone size={15} /> Join Existing Vault
          </button>
          <button
            type="button"
            className={`pairing-tab-btn ${activeTab === 'recovery' ? 'active' : ''}`}
            onClick={() => setActiveTab('recovery')}
          >
            <KeyRound size={15} /> Recovery Key & Devices
          </button>
        </div>

        {/* TAB 1: PAIR ANOTHER DEVICE */}
        {activeTab === 'pair' && (
          <div className="pairing-panel">
            <p className="settings-desc">
              Generate a 5-minute, single-use encrypted pairing code via your Personal PC Daemon.
              Scan the QR code with your phone camera, or paste the text code into another browser.
              Your PC Daemon never sees the plaintext Safe Master Key.
            </p>

            {!activeOffer ? (
              <div className="pairing-cta-box">
                <div className="vault-meta-chips">
                  <span>
                    <strong>Vault ID:</strong> <code>{vaultIdentity.vaultId}</code>
                  </span>
                  <span>
                    <strong>Safe Key ID:</strong>{' '}
                    <code>{formatKeyFingerprint(safeConfig.safeKeyFingerprint)}</code>
                  </span>
                </div>

                {offerError && <div className="error-banner">{offerError}</div>}

                <button
                  type="button"
                  className="btn-primary"
                  disabled={offerBusy}
                  onClick={() => void handleGeneratePairingOffer()}
                >
                  <QrCode size={16} />
                  {offerBusy ? 'Creating Encrypted Offer...' : 'Generate QR & Pairing Code'}
                </button>
              </div>
            ) : (
              <div className="pairing-offer-grid">
                <div className="qr-column">
                  <QrCodeSvg value={activeOffer.qrUri} />
                  <span className="qr-timer-pill">
                    Expires in {Math.floor(remainingSecs / 60)}:
                    {String(remainingSecs % 60).padStart(2, '0')} • Single-use
                  </span>
                </div>

                <div className="code-column">
                  <div className="code-block-group">
                    <label>Pairing Code (for Web or manual typing)</label>
                    <div className="copyable-code-row">
                      <code className="human-pair-code">
                        {formatHumanPairingCode(activeOffer.shortCode, activeOffer.pairingSecret)}
                      </code>
                      <button
                        type="button"
                        className="btn-secondary btn-xs"
                        onClick={() =>
                          void copyText(
                            'Pairing Code',
                            formatHumanPairingCode(activeOffer.shortCode, activeOffer.pairingSecret)
                          )
                        }
                      >
                        {copiedField === 'Pairing Code' ? <Check size={13} /> : <Copy size={13} />}
                        Copy
                      </button>
                    </div>
                  </div>

                  <div className="code-block-group">
                    <label>Full Pairing Link (paste directly into Web or Mobile)</label>
                    <div className="copyable-code-row">
                      <code className="uri-pair-code">{activeOffer.qrUri}</code>
                      <button
                        type="button"
                        className="btn-secondary btn-xs"
                        onClick={() => void copyText('Pairing Link', activeOffer.qrUri)}
                      >
                        {copiedField === 'Pairing Link' ? <Check size={13} /> : <Copy size={13} />}
                        Copy
                      </button>
                    </div>
                  </div>

                  <div className="code-block-group">
                    <label>PC LAN Endpoint</label>
                    <code className="endpoint-chip">{activeOffer.daemonUrl}</code>
                  </div>

                  <button
                    type="button"
                    className="btn-secondary btn-sm"
                    onClick={() => void handleGeneratePairingOffer()}
                  >
                    Regenerate New Code
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {/* TAB 2: JOIN EXISTING VAULT */}
        {activeTab === 'join' && (
          <div className="pairing-panel">
            {!pendingJoin ? (
              <>
                <div className="submode-toggle">
                  <button
                    type="button"
                    className={`btn-sm ${joinMethod === 'code' ? 'btn-primary' : 'btn-secondary'}`}
                    onClick={() => {
                      setJoinMethod('code');
                      setJoinError(null);
                    }}
                  >
                    Pairing Code / Link
                  </button>
                  <button
                    type="button"
                    className={`btn-sm ${joinMethod === 'recovery' ? 'btn-primary' : 'btn-secondary'}`}
                    onClick={() => {
                      setJoinMethod('recovery');
                      setJoinError(null);
                    }}
                  >
                    Offline Recovery Key
                  </button>
                </div>

                <form onSubmit={(e) => void handleVerifyJoinInput(e)} className="dialog-form">
                  {joinMethod === 'code' ? (
                    <>
                      <div className="form-group">
                        <label>Paste Full Pairing Link (`aokpair://...`) or `Code / Secret`</label>
                        <input
                          type="text"
                          placeholder="aokpair://v1?... or 7K4P-9M2X / K7P2-M9QX-4R8V-N3BW"
                          value={pairingInput}
                          onChange={(e) => setPairingInput(e.target.value)}
                        />
                      </div>
                      <div className="form-group">
                        <label>Personal PC LAN Endpoint URL (used if entering short Code / Secret)</label>
                        <input
                          type="text"
                          placeholder="http://192.168.1.x:4545"
                          value={fallbackDaemonUrl}
                          onChange={(e) => setFallbackDaemonUrl(e.target.value)}
                        />
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="form-group">
                        <label>Offline Vault Recovery Key (`AOK1-...`)</label>
                        <input
                          type="text"
                          placeholder="AOK1-XXXX-XXXX-XXXX-..."
                          value={recoveryInput}
                          onChange={(e) => setRecoveryInput(e.target.value)}
                        />
                      </div>
                      <div className="form-group">
                        <label>Personal PC LAN Endpoint URL (optional)</label>
                        <input
                          type="text"
                          placeholder="http://localhost:4545"
                          value={fallbackDaemonUrl}
                          onChange={(e) => setFallbackDaemonUrl(e.target.value)}
                        />
                      </div>
                    </>
                  )}

                  {joinError && <div className="error-banner">{joinError}</div>}

                  <button type="submit" className="btn-primary" disabled={joinBusy}>
                    <Link2 size={15} />
                    {joinBusy ? 'Decrypting Pairing Envelope...' : 'Continue to Local PIN Setup'}
                  </button>
                </form>
              </>
            ) : (
              <form onSubmit={(e) => void handleFinalizeJoin(e)} className="dialog-form">
                <div className="success-banner">
                  Verified Vault <code>{pendingJoin.vaultId}</code>
                  {pendingJoin.safeKeyFingerprint && (
                    <>
                      {' '}
                      • Safe Key ID:{' '}
                      <code>{formatKeyFingerprint(pendingJoin.safeKeyFingerprint)}</code>
                    </>
                  )}
                </div>

                {hasSafeKeyConflict && (
                  <div className="conflict-warning-box">
                    <div className="conflict-title">
                      <AlertTriangle size={16} />
                      <strong>This browser already has {localSafeNotesCount} local Safe note(s) under a different Safe key</strong>
                    </div>
                    <p>
                      Choose how to handle this browser&apos;s pre-existing local Safe notes before
                      adopting the paired vault&apos;s shared Safe Master Key:
                    </p>
                    <label className="checkbox-row">
                      <input
                        type="radio"
                        name="safe-conflict"
                        checked={conflictChoice === 'merge'}
                        onChange={() => setConflictChoice('merge')}
                      />
                      <span>
                        <strong>Merge &amp; Re-encrypt (Recommended):</strong> Unlock old local Safe
                        once and re-encrypt its notes under the paired vault key.
                      </span>
                    </label>
                    <label className="checkbox-row">
                      <input
                        type="radio"
                        name="safe-conflict"
                        checked={conflictChoice === 'archive'}
                        onChange={() => setConflictChoice('archive')}
                      />
                      <span>
                        <strong>Keep Paired Vault Key Only:</strong> Download a local backup of old
                        Safe notes and switch to the paired vault key.
                      </span>
                    </label>

                    {conflictChoice === 'merge' && !safeSessionKey && (
                      <div className="form-group">
                        <label>This Browser&apos;s Previous Safe PIN (to unlock &amp; merge)</label>
                        <input
                          type="password"
                          placeholder="Enter old local Safe PIN..."
                          value={oldLocalPin}
                          onChange={(e) => setOldLocalPin(e.target.value)}
                        />
                      </div>
                    )}
                  </div>
                )}

                {pendingJoin.rawSafeMasterKeyBase64 && (
                  <>
                    <div className="info-callout">
                      <Shield size={16} />
                      <span>
                        Choose a <strong>local Safe PIN for this browser</strong>. It is never
                        shared with other devices—your phone keeps its own separate PIN.
                      </span>
                    </div>

                    <div className="form-row-2">
                      <div className="form-group">
                        <label>New Local Safe PIN (4+ chars)</label>
                        <input
                          type="password"
                          autoFocus
                          placeholder="Enter local PIN..."
                          value={newLocalPin}
                          onChange={(e) => setNewLocalPin(e.target.value)}
                        />
                      </div>
                      <div className="form-group">
                        <label>Confirm Local Safe PIN</label>
                        <input
                          type="password"
                          placeholder="Re-enter local PIN..."
                          value={confirmLocalPin}
                          onChange={(e) => setConfirmLocalPin(e.target.value)}
                        />
                      </div>
                    </div>

                    <label className="checkbox-row">
                      <input
                        type="checkbox"
                        checked={enableBiometrics}
                        onChange={(e) => setEnableBiometrics(e.target.checked)}
                      />
                      <Fingerprint size={15} />
                      <span>Enable biometric unlock on this device</span>
                    </label>
                  </>
                )}

                {joinError && <div className="error-banner">{joinError}</div>}

                <div className="dialog-actions">
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => {
                      setPendingJoin(null);
                      setJoinError(null);
                    }}
                  >
                    Back
                  </button>
                  <button type="submit" className="btn-primary" disabled={joinBusy}>
                    {joinBusy ? 'Linking Device...' : 'Finish Pairing & Sync'}
                  </button>
                </div>
              </form>
            )}
          </div>
        )}

        {/* TAB 3: RECOVERY KEY & PAIRED DEVICES */}
        {activeTab === 'recovery' && (
          <div className="pairing-panel">
            <div className="vault-meta-chips">
              <span>
                <strong>Vault ID:</strong> <code>{vaultIdentity.vaultId}</code>
              </span>
              <span>
                <strong>Safe Key ID:</strong>{' '}
                <code>{formatKeyFingerprint(safeConfig.safeKeyFingerprint)}</code>
              </span>
              <span>
                <strong>This Device:</strong> {deviceProfile.deviceName} (
                <code>{deviceProfile.deviceId}</code>)
              </span>
            </div>

            <div className="recovery-box">
              <h4>
                <KeyRound size={15} /> Offline Vault Recovery Key
              </h4>
              <p className="settings-desc">
                Save or print this key offline. It lets you link a new device or restore your Safe
                and E2EE cloud backups even if all your current devices are lost—and you will set a
                fresh local PIN on the restored device.
              </p>

              {!revealedRecoveryKey ? (
                <>
                  {revealError && <div className="error-banner">{revealError}</div>}
                  <button
                    type="button"
                    className="btn-secondary btn-sm"
                    onClick={() => void handleRevealRecoveryKey()}
                  >
                    <KeyRound size={14} /> Reveal Recovery Key
                  </button>
                </>
              ) : (
                <div className="copyable-code-row">
                  <code className="recovery-key-code">{revealedRecoveryKey}</code>
                  <button
                    type="button"
                    className="btn-primary btn-xs"
                    onClick={() => void copyText('Recovery Key', revealedRecoveryKey)}
                  >
                    {copiedField === 'Recovery Key' ? <Check size={13} /> : <Copy size={13} />}
                    Copy
                  </button>
                </div>
              )}
            </div>

            <div className="paired-devices-section">
              <h4>
                <Laptop size={15} /> Paired Devices ({vaultIdentity.pairedDevices.length})
              </h4>
              <div className="paired-devices-list">
                {vaultIdentity.pairedDevices.map((d) => (
                  <div key={d.deviceId} className="paired-device-row">
                    <div>
                      <strong>{d.deviceName}</strong>{' '}
                      {d.deviceId === deviceProfile.deviceId && (
                        <span className="this-device-pill">This Device</span>
                      )}
                      <div className="device-sub-meta">
                        {d.platform} • <code>{d.deviceId}</code>
                      </div>
                    </div>
                    <span className="device-sync-time">
                      {d.lastSyncedAt
                        ? `Synced ${new Date(d.lastSyncedAt).toLocaleTimeString()}`
                        : 'Not synced yet'}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
