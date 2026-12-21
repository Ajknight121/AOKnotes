import { describe, expect, it } from 'vitest';
import {
  AutosaveController,
  BiometricKeyringAdapter,
  PluggableCloudBackupProvider,
  buildDocumentBlocks,
  buildMatchPreview,
  buildSeamlessEditorChunks,
  changeOrResetSafePin,
  computeDocumentStats,
  countExactMatches,
  createEncryptedPairingOffer,
  createLocalDeviceProfile,
  createNewNote,
  createVaultIdentity,
  decodeVaultRecoveryKey,
  decryptPairingOffer,
  decryptSafeNoteForSession,
  deriveCloudSyncSubkey,
  encodePairingQrPayload,
  encodeVaultRecoveryKey,
  exportNoteToFileArtifact,
  findChunkIndexForOffset,
  findEditorMatches,
  formatKeyFingerprint,
  formatMatchCountLabel,
  generateLargeNoteBenchmarkContent,
  generatePairingSecret,
  generateQrMatrix,
  isSearchQueryActive,
  mergeNotesByHlc,
  moveNoteToSafe,
  parseNoteFromJsonArtifact,
  parseNoteFromMarkdownArtifact,
  parsePairingInput,
  permanentlyDeleteNoteTombstone,
  processSnoozeAndTrashLifecycle,
  reconcileSqliteWithMirroredFiles,
  reconstructVersionContent,
  recordNoteVersionAndCompact,
  reencryptSafeNotesWithNewMasterKey,
  removeNoteFromSafe,
  restoreDeletedNote,
  searchNote,
  searchNotes,
  setupSafePin,
  snoozeDeleteNote,
  softDeleteNote,
  splitTextIntoHighlightSegments,
  unlockSafeSessionWithBiometrics,
  unlockSafeSessionWithPin,
  updateDocumentBlock,
  updateSeamlessEditorChunk,
  wrapExistingMasterKeyWithPin,
} from './index';

describe('@aoknotes/core — Unlimited Character Chunking & Virtualization Engine', () => {
  it('handles 1,000,000+ character notes with fast block indexing and incremental updates', () => {
    const massiveContent = generateLargeNoteBenchmarkContent(1_050_000);
    expect(massiveContent.length).toBeGreaterThan(1_000_000);

    const blocks = buildDocumentBlocks(massiveContent);
    expect(blocks.length).toBeGreaterThan(5_000);

    const updated = updateDocumentBlock(
      blocks,
      10,
      '## Edited Heading Inside 1M+ Char Note\nInserted second line smoothly'
    );
    expect(updated.blocks.length).toBe(blocks.length + 1);
    expect(updated.blocks[10].text).toBe('## Edited Heading Inside 1M+ Char Note');
    expect(updated.blocks[11].text).toBe('Inserted second line smoothly');

    const stats = computeDocumentStats(updated.content, updated.blocks.length);
    expect(stats.totalChars).toBeGreaterThan(1_000_000);
    expect(stats.totalWords).toBeGreaterThan(100_000);
  });

  it('keeps newlines inside the active seamless chunk when pressing Enter so the cursor moves down naturally', () => {
    const initialChunks = buildSeamlessEditorChunks('First line');
    expect(initialChunks).toHaveLength(1);

    const afterEnter = updateSeamlessEditorChunk(
      initialChunks,
      0,
      'First line\nSecond line typed after Enter'
    );
    expect(afterEnter.blocks).toHaveLength(1);
    expect(afterEnter.blocks[0].text).toBe('First line\nSecond line typed after Enter');
    expect(afterEnter.content).toBe('First line\nSecond line typed after Enter');
  });
});

describe('@aoknotes/core — Autosave (including App Exit Flush) & Space-Saving Delta Versioning', () => {
  it('flushes pending edits immediately when leaving the app via flushNow()', () => {
    const committed: Array<{ noteId: string; title: string; content: string; flushedOnExit: boolean }> = [];
    const controller = new AutosaveController((payload) => {
      committed.push(payload);
    }, 5_000); // long debounce to prove flushNow commits immediately

    controller.scheduleSave('note-1', 'Draft Title', 'Unsaved body before closing app');
    expect(controller.hasPendingChanges()).toBe(true);
    expect(committed.length).toBe(0);

    const didFlush = controller.flushNow();
    expect(didFlush).toBe(true);
    expect(controller.hasPendingChanges()).toBe(false);
    expect(committed).toHaveLength(1);
    expect(committed[0].flushedOnExit).toBe(true);
    expect(committed[0].content).toBe('Unsaved body before closing app');
  });

  it('stores compact line-level reverse deltas and never limits file size or drops recent history on huge notes', () => {
    const baseHuge = generateLargeNoteBenchmarkContent(300_000);
    let note = createNewNote({
      id: 'huge-note',
      title: 'Huge Engineering Log',
      content: baseHuge,
      now: 1_000_000,
    });

    // Perform 8 consecutive edits on a 300KB file
    for (let step = 1; step <= 8; step++) {
      const prev = note.content;
      const next = prev + `\nLine added at step ${step}: additional notes and observations.`;
      const nextTime = 1_000_000 + step * 60_000;
      const versions = recordNoteVersionAndCompact(note, prev, next, nextTime, true);
      note = {
        ...note,
        content: next,
        updatedAt: nextTime,
        versions,
      };
    }

    // Verify all 8 versions are preserved and their total delta size is tiny (< 5KB vs 2.4MB of full snapshots!)
    expect(note.versions.length).toBe(8);
    const totalDeltaBytes = note.versions.reduce((sum, v) => sum + v.byteSize, 0);
    expect(totalDeltaBytes).toBeLessThan(5_000);

    // Reconstruct the exact initial 300KB content from the oldest version delta
    const oldestVersion = note.versions[note.versions.length - 1];
    const reconstructedOldest = reconstructVersionContent(note, oldestVersion.id);
    expect(reconstructedOldest).toBe(baseHuge);
  });
});

describe('@aoknotes/core — Unified "Safe" Vault, Single-Login Unlock, Biometrics & PIN Reset', () => {
  it('sets up a new PIN on first lock, unlocks multiple Safe notes with one login, and supports PIN reset in Settings', async () => {
    let savedBiometricKey: string | undefined;
    const mockBiometrics: BiometricKeyringAdapter = {
      isAvailable: async () => true,
      saveMasterKeyForBiometrics: async (rawKey) => {
        savedBiometricKey = rawKey;
        return 'bio-key-1';
      },
      unlockMasterKeyWithBiometrics: async () => savedBiometricKey ?? null,
      clearBiometricKey: async () => {
        savedBiometricKey = undefined;
      },
    };

    // 1. User first locks a page -> creates Safe PIN "4829" + enables biometrics
    const { config: initialSafeConfig, sessionMasterKey } = await setupSafePin('4829', {
      enableBiometrics: true,
      biometricAdapter: mockBiometrics,
    });
    expect(initialSafeConfig.isConfigured).toBe(true);
    expect(initialSafeConfig.biometricsEnabled).toBe(true);

    // 2. Move two notes into the Safe
    const noteA = createNewNote({ title: 'Passport & Recovery Codes', content: 'Secret code 111' });
    const noteB = createNewNote({ title: 'Bank Vault Info', content: 'Account 999' });

    const lockedA = await moveNoteToSafe(noteA, sessionMasterKey);
    const lockedB = await moveNoteToSafe(noteB, sessionMasterKey);

    expect(lockedA.lock.inSafe).toBe(true);
    expect(lockedA.lock.isEncryptedAtRest).toBe(true);
    expect(lockedA.content).not.toContain('Secret code 111');
    expect(lockedB.content).not.toContain('Account 999');

    // 3. Wrong PIN is rejected
    await expect(unlockSafeSessionWithPin('0000', initialSafeConfig)).rejects.toThrow(
      'Incorrect Safe PIN.'
    );

    // 4. Single PIN login unlocks the Safe session and decrypts all notes in the Safe
    const unlockedByPin = await unlockSafeSessionWithPin('4829', initialSafeConfig);
    const viewA = await decryptSafeNoteForSession(lockedA, unlockedByPin.sessionMasterKey);
    const viewB = await decryptSafeNoteForSession(lockedB, unlockedByPin.sessionMasterKey);
    expect(viewA.content).toBe('Secret code 111');
    expect(viewB.content).toBe('Account 999');

    // 5. Biometric login also unlocks the Safe session in one tap
    const unlockedByBio = await unlockSafeSessionWithBiometrics(initialSafeConfig, mockBiometrics);
    const viewABio = await decryptSafeNoteForSession(lockedA, unlockedByBio.sessionMasterKey);
    expect(viewABio.content).toBe('Secret code 111');

    // 6. Reset / Change PIN in Settings to "9988" -> existing Safe notes remain accessible under new PIN!
    const { config: updatedSafeConfig } = await changeOrResetSafePin('9988', initialSafeConfig, {
      currentPin: '4829',
    });
    await expect(unlockSafeSessionWithPin('4829', updatedSafeConfig)).rejects.toThrow();

    const unlockedWithNewPin = await unlockSafeSessionWithPin('9988', updatedSafeConfig);
    const viewAAfterPinChange = await decryptSafeNoteForSession(
      lockedA,
      unlockedWithNewPin.sessionMasterKey
    );
    expect(viewAAfterPinChange.content).toBe('Secret code 111');

    // 7. Removing a note from the Safe restores it to the main board unencrypted
    const removedA = await removeNoteFromSafe(lockedA, unlockedWithNewPin.sessionMasterKey);
    expect(removedA.lock.inSafe).toBe(false);
    expect(removedA.lock.isEncryptedAtRest).toBe(false);
    expect(removedA.content).toBe('Secret code 111');
  });

  it('seamlessly falls back to pure-TS AES-256-GCM & PBKDF2-SHA256 when SubtleCrypto is unavailable (e.g. React Native / Hermes) and interoperates with native Web Crypto', async () => {
    const originalCrypto = globalThis.crypto;

    // 1. Simulate React Native / Hermes environment with NO `crypto.subtle`
    Object.defineProperty(globalThis, 'crypto', {
      value: {
        getRandomValues: originalCrypto.getRandomValues.bind(originalCrypto),
        subtle: undefined,
      },
      configurable: true,
    });

    let mobileConfig;
    let mobileLockedNote;
    try {
      const setup = await setupSafePin('7391');
      mobileConfig = setup.config;
      expect(mobileConfig.isConfigured).toBe(true);

      const note = createNewNote({
        title: 'Phone Secret Note',
        content: 'Encrypted on Hermes without SubtleCrypto! 🔐🚀',
      });
      mobileLockedNote = await moveNoteToSafe(note, setup.sessionMasterKey);
      expect(mobileLockedNote.lock.isEncryptedAtRest).toBe(true);
      expect(mobileLockedNote.content).not.toContain('Hermes');

      // Wrong PIN must be rejected by AES-GCM tag verification
      await expect(unlockSafeSessionWithPin('1111', mobileConfig)).rejects.toThrow(
        'Incorrect Safe PIN.'
      );

      // Correct PIN unlocks & decrypts cleanly in fallback mode
      const unlockedMobile = await unlockSafeSessionWithPin('7391', mobileConfig);
      const decryptedMobile = await decryptSafeNoteForSession(
        mobileLockedNote,
        unlockedMobile.sessionMasterKey
      );
      expect(decryptedMobile.content).toBe('Encrypted on Hermes without SubtleCrypto! 🔐🚀');
    } finally {
      // Restore native Web Crypto
      Object.defineProperty(globalThis, 'crypto', {
        value: originalCrypto,
        configurable: true,
      });
    }

    // 2. Now prove 100% interoperability: decrypt the mobile-encrypted Safe config & note
    // using NATIVE Web Crypto SubtleCrypto (simulating syncing the note from Phone -> PC/Web)!
    const unlockedByNativeWebCrypto = await unlockSafeSessionWithPin('7391', mobileConfig);
    const decryptedByNativeWebCrypto = await decryptSafeNoteForSession(
      mobileLockedNote,
      unlockedByNativeWebCrypto.sessionMasterKey
    );
    expect(decryptedByNativeWebCrypto.content).toBe(
      'Encrypted on Hermes without SubtleCrypto! 🔐🚀'
    );
  });
});

describe('@aoknotes/core — Deleting, Recently Deleted & Snooze Delete', () => {
  it('temporarily deletes a note with Snooze Delete and automatically restores it when the timer expires', () => {
    const now = 1_700_000_000_000;
    const activeNote = createNewNote({
      id: 'snooze-1',
      title: 'Check Seasonal Insurance Renewal',
      content: 'Bring this back in 3 days',
      now,
    });
    const trashedNote = softDeleteNote(
      createNewNote({ id: 'trash-1', title: 'Old Scratchpad', content: 'Delete me', now }),
      now
    );

    const snoozeUntil = now + 60_000; // 1 minute snooze delete
    const snoozed = snoozeDeleteNote(activeNote, snoozeUntil, now);
    expect(snoozed.status).toBe('snooze_deleted');

    // Halfway through snooze window -> still snooze_deleted
    const midCheck = processSnoozeAndTrashLifecycle([snoozed, trashedNote], now + 30_000);
    expect(midCheck.changed).toBe(false);
    expect(midCheck.restoredFromSnooze).toHaveLength(0);

    // After snoozeUntil expires -> automatically restored to active!
    const afterCheck = processSnoozeAndTrashLifecycle([snoozed, trashedNote], now + 61_000);
    expect(afterCheck.changed).toBe(true);
    expect(afterCheck.restoredFromSnooze).toHaveLength(1);
    expect(afterCheck.restoredFromSnooze[0].id).toBe('snooze-1');
    expect(afterCheck.restoredFromSnooze[0].status).toBe('active');
    expect(afterCheck.restoredFromSnooze[0].restoredFromSnoozeAt).toBe(now + 61_000);
  });
});

describe('@aoknotes/core — Exporting & Pluggable Backup / HLC Sync', () => {
  it('exports notes to Markdown, Plain Text, HTML, and AOK JSON and merges HLC sync deltas', async () => {
    const note = createNewNote({
      id: 'sync-1',
      title: 'Project Architecture',
      content: '- Local first\n- PC sync',
      tags: ['dev', 'local'],
      deviceId: 'phone-1',
      now: 1000,
    });

    const mdExport = exportNoteToFileArtifact(note, 'md');
    expect(mdExport.fileName).toBe('project-architecture.md');
    expect(mdExport.content).toContain('# Project Architecture');

    const newerRemote = {
      ...note,
      content: '- Local first\n- PC sync\n- Updated on PC',
      updatedAt: 2000,
      hlcTimestamp: '000000000002000-0000-pc-1',
    };

    const merged = mergeNotesByHlc([note], [newerRemote]);
    expect(merged.pulledCount).toBe(1);
    expect(merged.mergedNotes[0].content).toContain('Updated on PC');

    const cloudProvider = new PluggableCloudBackupProvider({
      id: 'cloud-1',
      type: 'user-cloud-webdav',
      displayName: 'User Own Cloud (WebDAV)',
      enabled: true,
      autoSyncWhenAvailable: false,
      endpointUrl: 'local-cloud-sim://webdav',
      encryptBeforeUpload: true,
    });

    const syncRes = await cloudProvider.syncDelta(merged.mergedNotes);
    expect(syncRes.result.pushedCount).toBe(1);
  });

  it('reconciles external edits made directly to .md or .aok.json files in the AOKnotes folder and preserves version history', () => {
    const originalNote = createNewNote({
      id: 'note-ext-1',
      title: 'Grocery List',
      content: '- Apples\n- Milk',
      tags: ['home'],
      deviceId: 'phone-1',
      now: 10_000,
    });

    // 1. Export note to both .aok.json and .md (as the Hybrid File Mirror does)
    const jsonArtifact = exportNoteToFileArtifact(originalNote, 'json');
    const mdArtifact = exportNoteToFileArtifact(originalNote, 'md');

    const parsedJson = parseNoteFromJsonArtifact(jsonArtifact.content);
    expect(parsedJson?.id).toBe('note-ext-1');

    // 2. Simulate user opening the .md file outside the app (e.g. Obsidian / Markor / VS Code)
    // and editing the body without changing the YAML frontmatter HLC
    const externallyEditedMd = mdArtifact.content.replace(
      '- Apples\n- Milk',
      '- Apples\n- Milk\n- Sourdough Bread (added outside app)'
    );

    const parsedMd = parseNoteFromMarkdownArtifact(externallyEditedMd, mdArtifact.fileName);
    expect(parsedMd.id).toBe('note-ext-1');
    expect(parsedMd.content).toBe('- Apples\n- Milk\n- Sourdough Bread (added outside app)');

    // 3. Also simulate dropping a brand-new plain Markdown file without frontmatter into the AOKnotes folder
    const brandNewExternalMd = '# Weekend Camping Plan\n\nPack tent, stove, and lantern.';

    const reconciled = reconcileSqliteWithMirroredFiles({
      sqliteNotes: [originalNote],
      jsonFileNotes: parsedJson ? [parsedJson] : [],
      markdownFiles: [
        { fileName: mdArtifact.fileName, content: externallyEditedMd, modifiedAtMs: 25_000 },
        { fileName: 'weekend-camping.md', content: brandNewExternalMd, modifiedAtMs: 26_000 },
      ],
      deviceId: 'phone-1',
      now: 30_000,
    });

    expect(reconciled.changed).toBe(true);
    expect(reconciled.externalMarkdownUpdatesCount).toBe(1);
    expect(reconciled.externalMarkdownImportsCount).toBe(1);
    expect(reconciled.mergedNotes).toHaveLength(2);

    const updatedGrocery = reconciled.mergedNotes.find((n) => n.id === 'note-ext-1')!;
    expect(updatedGrocery.content).toContain('Sourdough Bread (added outside app)');
    // Verify the previous in-app text was saved as a compact version delta!
    expect(updatedGrocery.versions).toHaveLength(1);
    expect(reconstructVersionContent(updatedGrocery, updatedGrocery.versions[0].id)).toBe(
      '- Apples\n- Milk'
    );

    const importedCamping = reconciled.mergedNotes.find((n) => n.id === 'ext-md-weekend-camping')!;
    expect(importedCamping.title).toBe('Weekend Camping Plan');
    expect(importedCamping.content).toBe('Pack tent, stove, and lantern.');
  });
});

describe('@aoknotes/core — Exact Note Search, Highlighting, Counting & Jump-to-Match', () => {
  it('matches exact characters including spaces, trailing spaces, double spaces, and regex metacharacters', () => {
    expect(isSearchQueryActive('')).toBe(false);
    expect(isSearchQueryActive(' ')).toBe(true);
    expect(isSearchQueryActive('   ')).toBe(true);

    const noteA = createNewNote({
      id: 'n-a',
      title: 'Shopping List',
      content: 'Buy milk and eggs.\nMilkshake is optional.\nDouble  space here [x] ($10.00).',
    });
    const noteB = createNewNote({
      id: 'n-b',
      title: 'No Spaces',
      content: 'MilkshakeOnly',
    });

    // Trailing space must match "milk " in noteA, NOT "Milkshake" in noteA or noteB
    const trailingSpaceResults = searchNotes([noteA, noteB], 'milk ');
    expect(trailingSpaceResults).toHaveLength(1);
    expect(trailingSpaceResults[0].note.id).toBe('n-a');
    expect(trailingSpaceResults[0].totalMatches).toBe(1);
    expect(formatMatchCountLabel(trailingSpaceResults[0].totalMatches)).toBe('1 match');

    // Pure space search matches every literal space across title + content
    const singleSpace = searchNote(noteA, ' ');
    expect(singleSpace).not.toBeNull();
    expect(singleSpace!.titleMatchCount).toBe(1);
    expect(singleSpace!.contentMatchCount).toBe(10);
    expect(singleSpace!.totalMatches).toBe(11);
    expect(formatMatchCountLabel(singleSpace!.totalMatches)).toBe('11 matches');

    // Double space only matches literal "  "
    const doubleSpace = searchNotes([noteA, noteB], '  ');
    expect(doubleSpace).toHaveLength(1);
    expect(doubleSpace[0].totalMatches).toBe(1);

    // Regex metacharacters match literally
    const literalRegexChars = searchNote(noteA, '[x] ($10.00)');
    expect(literalRegexChars).not.toBeNull();
    expect(literalRegexChars!.totalMatches).toBe(1);

    // Case-sensitive mode differentiates casing
    expect(countExactMatches('Milk and milk', 'milk', false).count).toBe(2);
    expect(countExactMatches('Milk and milk', 'milk', true).count).toBe(1);
  });

  it('builds a contextual preview around deep matches with highlighted segments and counts non-overlapping occurrences', () => {
    expect(countExactMatches('aaaa', 'aa').count).toBe(2);

    const prefix = 'Intro line.\n'.repeat(80);
    const note = createNewNote({
      id: 'deep-note',
      title: 'Field Log',
      content: `${prefix}Checkpoint alpha beta reached.\nSecond alpha beta confirmed.`,
    });

    const res = searchNote(note, 'alpha beta');
    expect(res).not.toBeNull();
    expect(res!.totalMatches).toBe(2);
    expect(res!.previewHasLeadingEllipsis).toBe(true);

    const matchedTexts = res!.previewSegments.filter((s) => s.isMatch).map((s) => s.text);
    expect(matchedTexts).toEqual(['alpha beta', 'alpha beta']);

    // Also verify highlight segment splitting preserves exact spaces
    const segs = splitTextIntoHighlightSegments('a  b  c', '  ');
    expect(segs.filter((s) => s.isMatch).map((s) => s.text)).toEqual(['  ', '  ']);

    // Verify preview when only title matches still returns clean content preview
    const titleOnly = buildMatchPreview('Some body content here', 'NotInBody');
    expect(titleOnly.segments[0].isMatch).toBe(false);
    expect(titleOnly.segments[0].text).toBe('Some body content here');
  });

  it('locates first matching instance and virtualized chunk index inside massive 500K+ character notes', () => {
    const huge = generateLargeNoteBenchmarkContent(500_000) + '\nUNIQUE EXACT TARGET PHRASE 999';
    const chunks = buildSeamlessEditorChunks(huge);
    expect(chunks.length).toBeGreaterThan(50);

    const { matches, totalCount } = findEditorMatches(
      'Massive Benchmark',
      huge,
      'UNIQUE EXACT TARGET PHRASE 999'
    );
    expect(totalCount).toBe(1);
    expect(matches).toHaveLength(1);
    expect(matches[0].field).toBe('content');

    const chunkIdx = findChunkIndexForOffset(chunks, matches[0].offset);
    expect(chunkIdx).toBe(chunks.length - 1);
    const localOffset = matches[0].offset - chunks[chunkIdx].charOffset;
    expect(chunks[chunkIdx].text.slice(localOffset, localOffset + matches[0].length)).toBe(
      'UNIQUE EXACT TARGET PHRASE 999'
    );
  });
});

describe('@aoknotes/core — Local-First Vault Identity, Per-Device PINs, Pairing, Recovery Key, QR & Tombstones', () => {
  it('supports independent Safe PINs per device sharing one 256-bit Safe Master Key and independent PIN changes', async () => {
    const devA = createLocalDeviceProfile('web', 'Desktop Browser');
    const vaultA = createVaultIdentity(devA, 'Work & Home Vault');

    // Device A sets up Safe with PIN "1111" and locks a secret note
    const setupA = await setupSafePin('1111');
    expect(setupA.safeKeyFingerprint).toHaveLength(16);
    expect(formatKeyFingerprint(setupA.safeKeyFingerprint)).toMatch(
      /^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/
    );

    const secretNote1 = createNewNote({
      id: 'safe-sync-1',
      title: 'Passport Numbers',
      content: 'Top Secret Passport Info #1',
      deviceId: devA.deviceId,
    });
    const lockedNote1 = await moveNoteToSafe(secretNote1, setupA.sessionMasterKey, devA.deviceId);
    expect(lockedNote1.hlcTimestamp > secretNote1.hlcTimestamp).toBe(true);

    // Device A creates a zero-knowledge encrypted pairing offer
    const pairingSecret = generatePairingSecret();
    const offer = await createEncryptedPairingOffer(
      {
        vaultId: vaultA.vaultId,
        vaultName: vaultA.vaultName,
        rawSafeMasterKeyBase64: setupA.rawMasterKeyBase64,
        safeKeyFingerprint: setupA.safeKeyFingerprint,
      },
      pairingSecret
    );

    // Ciphertext must not leak plaintext vault key
    expect(offer.ciphertextBase64).not.toContain(setupA.rawMasterKeyBase64);

    // Wrong pairing secret must fail AES-GCM authentication
    await expect(decryptPairingOffer(offer, 'AAAA-BBBB-CCCC-DDDD')).rejects.toThrow();

    // Device B decrypts offer and wraps the SAME 256-bit master key with its OWN local PIN "987654"
    const decryptedOffer = await decryptPairingOffer(offer, pairingSecret);
    expect(decryptedOffer.vaultId).toBe(vaultA.vaultId);
    expect(decryptedOffer.safeKeyFingerprint).toBe(setupA.safeKeyFingerprint);

    const setupB = await wrapExistingMasterKeyWithPin(
      decryptedOffer.rawSafeMasterKeyBase64!,
      '987654'
    );
    expect(setupB.safeKeyFingerprint).toBe(setupA.safeKeyFingerprint);

    // Device B rejects Device A's PIN ("1111"), unlocks with its own PIN ("987654"), and decrypts Device A's Safe note
    await expect(unlockSafeSessionWithPin('1111', setupB.config)).rejects.toThrow(
      'Incorrect Safe PIN.'
    );
    const unlockedB = await unlockSafeSessionWithPin('987654', setupB.config);
    const decryptedOnB = await decryptSafeNoteForSession(lockedNote1, unlockedB.sessionMasterKey);
    expect(decryptedOnB.content).toBe('Top Secret Passport Info #1');

    // Device A changes its local PIN from "1111" -> "2222" and locks a second Safe note
    const changedA = await changeOrResetSafePin('2222', setupA.config, { currentPin: '1111' });
    const lockedNote2 = await moveNoteToSafe(
      createNewNote({ id: 'safe-sync-2', title: 'Bank Backup', content: 'Recovery 42', deviceId: devA.deviceId }),
      changedA.sessionMasterKey,
      devA.deviceId
    );

    // Device B STILL unlocks with "987654" and decrypts BOTH Safe notes!
    const unlockedBAgain = await unlockSafeSessionWithPin('987654', setupB.config);
    const decrypted2OnB = await decryptSafeNoteForSession(lockedNote2, unlockedBAgain.sessionMasterKey);
    expect(decrypted2OnB.content).toBe('Recovery 42');
  });

  it('encodes & decodes Offline Recovery Keys with checksum typo detection and derives Cloud E2EE subkey', async () => {
    const setup = await setupSafePin('4321');
    const recoveryKey = encodeVaultRecoveryKey('v1-abcdef0123456789', setup.rawMasterKeyBase64);
    expect(recoveryKey.startsWith('AOK1-')).toBe(true);

    const decoded = decodeVaultRecoveryKey(recoveryKey);
    expect(decoded.vaultId).toBe('v1-abcdef0123456789');
    expect(decoded.rawMasterKeyBase64).toBe(setup.rawMasterKeyBase64);
    expect(decoded.safeKeyFingerprint).toBe(setup.safeKeyFingerprint);

    // Flip 1 character in the recovery key -> checksum must reject it
    const lastChar = recoveryKey[recoveryKey.length - 1];
    const mutatedChar = lastChar === 'A' ? 'B' : 'A';
    const typoKey = recoveryKey.slice(0, -1) + mutatedChar;
    expect(() => decodeVaultRecoveryKey(typoKey)).toThrow(/checksum/i);

    // Cloud E2EE subkey derived from Vault Master Key encrypts simulated cloud vault end-to-end
    const cloudSubkey = deriveCloudSyncSubkey(decoded.rawMasterKeyBase64);
    const cloudProvider = new PluggableCloudBackupProvider({
      id: 'cloud-e2ee',
      type: 'user-cloud-s3',
      displayName: 'E2EE S3',
      enabled: true,
      autoSyncWhenAvailable: false,
      endpointUrl: 'local-cloud-sim://e2ee-test',
      encryptBeforeUpload: true,
    });

    const note = createNewNote({ id: 'cloud-1', title: 'Private Journal', content: 'Cloud E2EE secret text' });
    await cloudProvider.syncDelta([note], undefined, {
      vaultId: decoded.vaultId,
      safeKeyFingerprint: decoded.safeKeyFingerprint,
      cloudSubkeyBase64: cloudSubkey,
    });

    const rawBlob = cloudProvider.getEncryptedCloudBlobForTest();
    expect(rawBlob).not.toBeNull();
    expect(rawBlob!.ciphertextBase64).not.toContain('Cloud E2EE secret text');

    // A fresh device with the same Recovery Key restores the encrypted cloud note
    const pulled = await cloudProvider.syncDelta([], undefined, {
      vaultId: decoded.vaultId,
      safeKeyFingerprint: decoded.safeKeyFingerprint,
      cloudSubkeyBase64: deriveCloudSyncSubkey(decoded.rawMasterKeyBase64),
    });
    expect(pulled.mergedNotes).toHaveLength(1);
    expect(pulled.mergedNotes[0].content).toBe('Cloud E2EE secret text');
  });

  it('merges two separate pre-existing Safes cleanly via reencryptSafeNotesWithNewMasterKey', async () => {
    const webSafe = await setupSafePin('1111');
    const mobileSafe = await setupSafePin('9999');

    const mobileSecret = await moveNoteToSafe(
      createNewNote({ id: 'mob-safe-1', title: 'Old Phone Secret', content: 'Door PIN 8822', deviceId: 'mob-1' }),
      mobileSafe.sessionMasterKey,
      'mob-1'
    );

    const { notes: migrated, migratedCount } = await reencryptSafeNotesWithNewMasterKey(
      [mobileSecret],
      mobileSafe.sessionMasterKey,
      webSafe.sessionMasterKey,
      'mob-1'
    );
    expect(migratedCount).toBe(1);

    const openedWithWebKey = await decryptSafeNoteForSession(migrated[0], webSafe.sessionMasterKey);
    expect(openedWithWebKey.content).toBe('Door PIN 8822');
  });

  it('propagates soft deletes, restores, and permanent delete tombstones via HLC without resurrecting deleted notes', () => {
    const baseTime = 1_710_000_000_000;
    const note = createNewNote({
      id: 'del-sync-1',
      title: 'Temporary Scratchpad',
      content: 'Will be permanently deleted',
      deviceId: 'web-a',
      now: baseTime,
    });

    // Soft delete advances HLC and wins over older active copy on remote
    const trashed = softDeleteNote(note, baseTime + 1000, 'mobile-b');
    const afterTrashMerge = mergeNotesByHlc([note], [trashed]);
    expect(afterTrashMerge.mergedNotes[0].status).toBe('trashed');

    // Restore advances HLC and wins over older trashed copy
    const restored = restoreDeletedNote(trashed, baseTime + 2000, 'web-a');
    const afterRestoreMerge = mergeNotesByHlc([trashed], [restored]);
    expect(afterRestoreMerge.mergedNotes[0].status).toBe('active');

    // Permanent delete tombstone strips content, advances HLC, and beats older active copy
    const tombstone = permanentlyDeleteNoteTombstone(restored, 'mobile-b', baseTime + 3000);
    expect(tombstone.status).toBe('deleted');
    expect(tombstone.content).toBe('');

    const afterTombstoneMerge = mergeNotesByHlc([restored], [tombstone]);
    expect(afterTombstoneMerge.mergedNotes).toHaveLength(1);
    expect(afterTombstoneMerge.mergedNotes[0].status).toBe('deleted');
  });

  it('encodes/parses pairing QR URIs & text codes and generates valid ISO/IEC 18004 QR matrices', () => {
    const uri = encodePairingQrPayload({
      daemonUrl: 'http://192.168.1.42:4545',
      shortCode: '7K4P-9M2X',
      pairingSecret: 'K7P2-M9QX-4R8V-N3BW',
    });
    expect(uri.startsWith('aokpair://v1?')).toBe(true);

    const parsedUri = parsePairingInput(uri);
    expect(parsedUri).toEqual({
      daemonUrl: 'http://192.168.1.42:4545',
      shortCode: '7K4P-9M2X',
      pairingSecret: 'K7P2-M9QX-4R8V-N3BW',
    });

    const parsedManual = parsePairingInput(
      '7K4P-9M2X / K7P2-M9QX-4R8V-N3BW',
      'http://192.168.1.42:4545/'
    );
    expect(parsedManual).toEqual(parsedUri);

    const qr = generateQrMatrix(uri);
    expect(qr.version).toBeGreaterThanOrEqual(4);
    expect(qr.size).toBe(17 + 4 * qr.version);
    expect(qr.modules).toHaveLength(qr.size);
    // Verify top-left 7x7 finder outer border & 3x3 center dark modules
    expect(qr.modules[0][0]).toBe(true);
    expect(qr.modules[3][3]).toBe(true);
    expect(qr.modules[1][1]).toBe(false);
    // Verify dark module at (4*version + 9, 8)
    expect(qr.modules[4 * qr.version + 9][8]).toBe(true);
  });
});
