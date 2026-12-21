import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import {
  PersonalPcSyncProvider,
  VaultMismatchError,
  createEncryptedPairingOffer,
  createLocalDeviceProfile,
  createNewNote,
  createVaultIdentity,
  decryptPairingOffer,
  decryptSafeNoteForSession,
  generatePairingSecret,
  moveNoteToSafe,
  permanentlyDeleteNoteTombstone,
  setupSafePin,
  unlockSafeSessionWithPin,
  wrapExistingMasterKeyWithPin,
} from '@aoknotes/core';
import { createPcDaemonServer } from './server.js';

describe('@aoknotes/pc-daemon — Personal PC Auto Sync, Manual Backup & Desktop Share', () => {
  let tempVaultDir: string;
  let daemon: ReturnType<typeof createPcDaemonServer>;
  let baseUrl: string;

  beforeEach(async () => {
    tempVaultDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aoknotes-pc-test-'));
    daemon = createPcDaemonServer({ vaultDir: tempVaultDir });
    await new Promise<void>((resolve) => {
      daemon.server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = daemon.server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => daemon.server.close(() => resolve()));
    fs.rmSync(tempVaultDir, { recursive: true, force: true });
  });

  it('syncs notes automatically via PersonalPcSyncProvider, creates one-time snapshots, and shares files to desktop', async () => {
    const provider = new PersonalPcSyncProvider({
      id: 'pc-local-1',
      type: 'pc-local',
      displayName: 'My Personal PC',
      enabled: true,
      autoSyncWhenAvailable: true,
      endpointUrl: baseUrl,
      encryptBeforeUpload: false,
    });

    const status = await provider.testConnection();
    expect(status.online).toBe(true);

    const phoneNote = createNewNote({
      id: 'phone-note-1',
      title: 'Grocery & Hardware List',
      content: '- AA Batteries\n- Espresso beans',
      deviceId: 'phone-device',
    });

    // 1. Automatic delta sync while PC is on
    const syncOutcome = await provider.syncDelta([phoneNote]);
    expect(syncOutcome.result.pushedCount).toBe(1);
    expect(daemon.readVaultNotes()).toHaveLength(1);
    expect(daemon.readVaultNotes()[0].title).toBe('Grocery & Hardware List');

    // 2. Manual one-time snapshot backup
    const backupRes = await provider.manualOneTimeBackup([phoneNote]);
    expect(backupRes.mode).toBe('manual-onetime');
    expect(backupRes.snapshotPath).toBeDefined();
    expect(fs.existsSync(backupRes.snapshotPath!)).toBe(true);

    // 3. Direct Share with Desktop
    const shareRes = await provider.shareNoteToDesktop(phoneNote, 'md');
    expect(shareRes.fileName).toBe('grocery-hardware-list.md');
    expect(fs.existsSync(shareRes.savedPath)).toBe(true);
    const sharedFileContent = fs.readFileSync(shareRes.savedPath, 'utf8');
    expect(sharedFileContent).toContain('# Grocery & Hardware List');
  });

  it('relays zero-knowledge single-use pairing offers, syncs Safe notes across devices with different PINs, enforces vault matching, and syncs tombstones', async () => {
    const webDevice = createLocalDeviceProfile('web', 'Work Laptop');
    const phoneDevice = createLocalDeviceProfile('android', 'Pixel Phone');
    const vault = createVaultIdentity(webDevice, 'Personal Vault');

    const webProvider = new PersonalPcSyncProvider({
      id: 'pc-web',
      type: 'pc-local',
      displayName: 'PC',
      enabled: true,
      autoSyncWhenAvailable: true,
      endpointUrl: baseUrl,
      encryptBeforeUpload: false,
    });

    // 1. Web sets up Safe with PIN "1111", locks a note, and syncs to PC Daemon
    const webSafe = await setupSafePin('1111');
    const secretNote = await moveNoteToSafe(
      createNewNote({
        id: 'safe-lan-1',
        title: 'Tax Pin',
        content: 'IRS PIN 90210',
        deviceId: webDevice.deviceId,
      }),
      webSafe.sessionMasterKey,
      webDevice.deviceId
    );

    const firstSync = await webProvider.syncDelta([secretNote], undefined, {
      vaultId: vault.vaultId,
      vaultName: vault.vaultName,
      device: webDevice,
      safeKeyFingerprint: webSafe.safeKeyFingerprint,
    });
    expect(firstSync.vaultMeta?.vaultId).toBe(vault.vaultId);
    expect(firstSync.vaultMeta?.safeKeyFingerprint).toBe(webSafe.safeKeyFingerprint);

    // 2. Web posts zero-knowledge encrypted pairing offer to PC Daemon
    const pairingSecret = generatePairingSecret();
    const offer = await createEncryptedPairingOffer(
      {
        vaultId: vault.vaultId,
        vaultName: vault.vaultName,
        rawSafeMasterKeyBase64: webSafe.rawMasterKeyBase64,
        safeKeyFingerprint: webSafe.safeKeyFingerprint,
      },
      pairingSecret
    );
    const posted = await webProvider.createPairingOffer(offer);
    expect(daemon.getActivePairingOfferCount()).toBe(1);

    // 3. Phone claims the offer (single-use burn!) and sets its OWN local PIN "987654"
    const phoneProvider = new PersonalPcSyncProvider({
      id: 'pc-phone',
      type: 'pc-local',
      displayName: 'PC',
      enabled: true,
      autoSyncWhenAvailable: true,
      endpointUrl: baseUrl,
      encryptBeforeUpload: false,
    });
    const claimedOffer = await phoneProvider.claimPairingOffer(posted.shortCode);
    expect(daemon.getActivePairingOfferCount()).toBe(0);

    // Second claim attempt must fail (single-use)
    await expect(phoneProvider.claimPairingOffer(posted.shortCode)).rejects.toThrow(/not found|used/i);

    const decryptedPayload = await decryptPairingOffer(claimedOffer, pairingSecret);
    const phoneSafe = await wrapExistingMasterKeyWithPin(
      decryptedPayload.rawSafeMasterKeyBase64!,
      '987654'
    );

    // 4. Phone syncs with PC Daemon, unlocks with its OWN PIN "987654", and decrypts Web's Safe note!
    const phoneSync = await phoneProvider.syncDelta([], undefined, {
      vaultId: decryptedPayload.vaultId,
      device: phoneDevice,
      safeKeyFingerprint: phoneSafe.safeKeyFingerprint,
    });
    expect(phoneSync.mergedNotes).toHaveLength(1);
    expect(phoneSync.vaultMeta?.pairedDevices).toHaveLength(2);

    const unlockedPhone = await unlockSafeSessionWithPin('987654', phoneSafe.config);
    const decryptedOnPhone = await decryptSafeNoteForSession(
      phoneSync.mergedNotes[0],
      unlockedPhone.sessionMasterKey
    );
    expect(decryptedOnPhone.content).toBe('IRS PIN 90210');

    // 5. Phone permanently deletes the note (tombstone) -> Web syncs and sees status === 'deleted' (no resurrection!)
    const tombstone = permanentlyDeleteNoteTombstone(
      phoneSync.mergedNotes[0],
      phoneDevice.deviceId,
      Date.now() + 5000
    );
    await phoneProvider.syncDelta([tombstone], undefined, {
      vaultId: decryptedPayload.vaultId,
      device: phoneDevice,
      safeKeyFingerprint: phoneSafe.safeKeyFingerprint,
    });

    const webPull = await webProvider.syncDelta([secretNote], undefined, {
      vaultId: vault.vaultId,
      device: webDevice,
      safeKeyFingerprint: webSafe.safeKeyFingerprint,
    });
    expect(webPull.mergedNotes[0].status).toBe('deleted');

    // 6. Unpaired Device C with a different vaultId is rejected with VaultMismatchError (HTTP 409)
    const strangerDevice = createLocalDeviceProfile('web', 'Stranger');
    const strangerVault = createVaultIdentity(strangerDevice, 'Other Vault');
    await expect(
      webProvider.syncDelta([], undefined, {
        vaultId: strangerVault.vaultId,
        device: strangerDevice,
      })
    ).rejects.toBeInstanceOf(VaultMismatchError);
  });
});
