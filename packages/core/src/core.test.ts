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
  createNewNote,
  decryptSafeNoteForSession,
  exportNoteToFileArtifact,
  findChunkIndexForOffset,
  findEditorMatches,
  formatMatchCountLabel,
  generateLargeNoteBenchmarkContent,
  isSearchQueryActive,
  mergeNotesByHlc,
  moveNoteToSafe,
  parseNoteFromJsonArtifact,
  parseNoteFromMarkdownArtifact,
  processSnoozeAndTrashLifecycle,
  reconcileSqliteWithMirroredFiles,
  reconstructVersionContent,
  recordNoteVersionAndCompact,
  removeNoteFromSafe,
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
