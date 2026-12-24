import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AppState,
  AppStateStatus,
  BackHandler,
  FlatList,
  Platform,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import {
  AutosaveController,
  DocumentBlock,
  Note,
  SNOOZE_DELETE_PRESETS,
  buildSeamlessEditorChunks,
  computeDocumentStats,
  findChunkIndexForOffset,
  findEditorMatches,
  formatMatchCountLabel,
  generateLargeNoteBenchmarkContent,
  isSearchQueryActive,
  splitTextIntoHighlightSegments,
  updateSeamlessEditorChunk,
} from '@aoknotes/core';

interface MobileVirtualizedEditorProps {
  note: Note;
  initialSearchQuery?: string;
  initialSearchCaseSensitive?: boolean;
  onSaveNote: (
    noteId: string,
    title: string,
    content: string,
    flushedOnExit: boolean
  ) => void;
  onToggleSafe: (note: Note) => void;
  onSnoozeDelete: (note: Note, snoozeUntil: number) => void;
  onSoftDelete: (note: Note) => void;
  onShareToDesktop: (note: Note) => void;
  onClose: () => void;
}

export const MobileVirtualizedEditor: React.FC<MobileVirtualizedEditorProps> = ({
  note,
  initialSearchQuery = '',
  initialSearchCaseSensitive = false,
  onSaveNote,
  onToggleSafe,
  onSnoozeDelete,
  onSoftDelete,
  onShareToDesktop,
  onClose,
}) => {
  const [title, setTitle] = useState(note.title);
  const [content, setContent] = useState(note.content);
  const [chunks, setChunks] = useState<DocumentBlock[]>(() =>
    buildSeamlessEditorChunks(note.content, 2800, 44)
  );

  // Exact in-note search & jump-to-first-match state
  const [showSearchBar, setShowSearchBar] = useState(() =>
    isSearchQueryActive(initialSearchQuery)
  );
  const [openedFindManually, setOpenedFindManually] = useState(false);
  const [editorSearchQuery, setEditorSearchQuery] = useState(initialSearchQuery);
  const [editorCaseSensitive, setEditorCaseSensitive] = useState(initialSearchCaseSensitive);
  const [activeMatchIndex, setActiveMatchIndex] = useState(0);
  const [isHighlightView, setIsHighlightView] = useState(() =>
    isSearchQueryActive(initialSearchQuery)
  );
  const [jumpSeq, setJumpSeq] = useState(() =>
    isSearchQueryActive(initialSearchQuery) ? 1 : 0
  );
  const [pendingFocusChunk, setPendingFocusChunk] = useState<number | null>(null);

  const flatListRef = useRef<FlatList<DocumentBlock> | null>(null);
  const editorSearchInputRef = useRef<React.ComponentRef<typeof TextInput> | null>(null);
  const chunkInputRefs = useRef<Record<number, React.ComponentRef<typeof TextInput> | null>>({});
  const lastScrolledKeyRef = useRef<string | null>(null);

  const onSaveRef = useRef(onSaveNote);
  onSaveRef.current = onSaveNote;

  const autosaveRef = useRef<AutosaveController | null>(null);
  if (!autosaveRef.current) {
    autosaveRef.current = new AutosaveController((payload) => {
      onSaveRef.current(
        payload.noteId,
        payload.title,
        payload.content,
        payload.flushedOnExit
      );
    }, 400);
  }

  // Immediately flush and save contents when the user leaves or backgrounds the phone app!
  useEffect(() => {
    const controller = autosaveRef.current;
    const subscription = AppState.addEventListener(
      'change',
      (nextAppState: AppStateStatus) => {
        if (nextAppState === 'background' || nextAppState === 'inactive') {
          controller?.flushNow();
        }
      }
    );

    return () => {
      subscription.remove();
      controller?.flushNow();
    };
  }, []);

  // Handle Android hardware / gesture back inside the editor so it never exits Expo Go
  useEffect(() => {
    if (Platform.OS !== 'android') return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      if (showSearchBar && openedFindManually) {
        setShowSearchBar(false);
        setOpenedFindManually(false);
        setIsHighlightView(false);
        setEditorSearchQuery('');
        return true;
      }
      autosaveRef.current?.flushNow();
      onClose();
      return true;
    });
    return () => subscription.remove();
  }, [showSearchBar, openedFindManually, onClose]);

  const stats = useMemo(() => computeDocumentStats(content), [content]);

  const isEditorSearchActive = isSearchQueryActive(editorSearchQuery);

  const editorSearch = useMemo(
    () => findEditorMatches(title, content, editorSearchQuery, editorCaseSensitive),
    [title, content, editorSearchQuery, editorCaseSensitive]
  );

  const clampedMatchIndex =
    editorSearch.matches.length > 0
      ? Math.min(activeMatchIndex, editorSearch.matches.length - 1)
      : 0;

  const activeMatch =
    editorSearch.matches.length > 0 ? editorSearch.matches[clampedMatchIndex] : null;

  const activeContentChunkIndex = useMemo(() => {
    if (!activeMatch || activeMatch.field !== 'content') return -1;
    return findChunkIndexForOffset(chunks, activeMatch.offset);
  }, [activeMatch, chunks]);

  const scrollToActiveMatch = useCallback(
    (activeLineYInChunk?: number) => {
      if (!activeMatch) return;

      if (activeMatch.field === 'title') {
        flatListRef.current?.scrollToOffset({ offset: 0, animated: false });
        return;
      }

      if (activeContentChunkIndex < 0) return;

      const lineY = activeLineYInChunk ?? 0;

      if (activeContentChunkIndex === 0) {
        flatListRef.current?.scrollToOffset({
          offset: Math.max(0, 10 + lineY - 80),
          animated: false,
        });
        return;
      }

      try {
        flatListRef.current?.scrollToIndex({
          index: activeContentChunkIndex,
          animated: false,
          viewPosition: 0,
          viewOffset: 80 - lineY,
        });
      } catch {
        let estimatedY = 0;
        for (let i = 0; i < activeContentChunkIndex; i++) {
          estimatedY += chunks[i]?.estimatedHeight ?? 240;
        }
        flatListRef.current?.scrollToOffset({
          offset: Math.max(0, estimatedY + lineY - 80),
          animated: false,
        });
      }
    },
    [activeMatch, activeContentChunkIndex, chunks]
  );

  // Automatically jump to the first matching instance on open (and on Prev/Next match navigation)
  useEffect(() => {
    if (jumpSeq === 0 || !activeMatch) return;
    lastScrolledKeyRef.current = null;

    const timer = setTimeout(() => {
      if (activeMatch.field === 'title') {
        scrollToActiveMatch(0);
        return;
      }

      const targetChunk = chunks[activeContentChunkIndex];
      if (!targetChunk) return;

      // Estimate vertical offset within chunk for immediate initial scroll; refined on exact onLayout
      const localOffset = Math.max(0, activeMatch.offset - targetChunk.charOffset);
      const beforeText = targetChunk.text.slice(0, localOffset);
      const rawLines = beforeText.split('\n');
      let approxVisualLines = 0;
      for (let i = 0; i < rawLines.length - 1; i++) {
        approxVisualLines += Math.max(1, Math.ceil((rawLines[i].length || 1) / 38));
      }
      approxVisualLines += Math.floor(rawLines[rawLines.length - 1].length / 38);
      scrollToActiveMatch(approxVisualLines * 24);
    }, 60);

    return () => clearTimeout(timer);
  }, [jumpSeq, activeMatch, activeContentChunkIndex, chunks, scrollToActiveMatch]);

  // Focus chunk TextInput when transitioning from highlight view into edit mode
  useEffect(() => {
    if (pendingFocusChunk === null || isHighlightView) return;
    const timer = setTimeout(() => {
      chunkInputRefs.current[pendingFocusChunk]?.focus();
      setPendingFocusChunk(null);
    }, 60);
    return () => clearTimeout(timer);
  }, [pendingFocusChunk, isHighlightView]);

  const stepMatch = useCallback(
    (delta: number) => {
      if (editorSearch.matches.length === 0) return;
      setIsHighlightView(true);
      setActiveMatchIndex((prev) => {
        const len = editorSearch.matches.length;
        return ((prev + delta) % len + len) % len;
      });
      setJumpSeq((s) => s + 1);
    },
    [editorSearch.matches.length]
  );

  const handleChunkChange = (index: number, nextText: string) => {
    const updated = updateSeamlessEditorChunk(chunks, index, nextText, 44);
    setChunks(updated.blocks);
    setContent(updated.content);
    autosaveRef.current?.scheduleSave(note.id, title, updated.content);
  };

  const handleAddStressTest = () => {
    const large = generateLargeNoteBenchmarkContent(250_000);
    const merged = content ? `${content}\n\n${large}` : large;
    setContent(merged);
    setChunks(buildSeamlessEditorChunks(merged, 2800, 44));
    autosaveRef.current?.scheduleSave(note.id, title, merged);
    autosaveRef.current?.flushNow();
  };

  const renderHighlightedSegments = (
    text: string,
    globalBaseOffset: number,
    matchField: 'title' | 'content'
  ) => {
    const segments = splitTextIntoHighlightSegments(
      text,
      editorSearchQuery,
      editorCaseSensitive
    );
    let runningOffset = 0;

    return segments.map((seg, segIdx) => {
      const segGlobalOffset = globalBaseOffset + runningOffset;
      runningOffset += seg.text.length;

      if (!seg.isMatch) {
        return <Text key={segIdx}>{seg.text}</Text>;
      }

      const isCurrent =
        activeMatch?.field === matchField && activeMatch.offset === segGlobalOffset;

      return (
        <Text
          key={segIdx}
          style={[
            styles.inlineMatchHighlight,
            isCurrent ? styles.inlineMatchHighlightActive : undefined,
          ]}
        >
          {seg.text}
        </Text>
      );
    });
  };

  const renderHighlightedChunk = (item: DocumentBlock, index: number) => {
    const isTargetChunk =
      activeMatch?.field === 'content' && index === activeContentChunkIndex;

    if (!isTargetChunk || !activeMatch) {
      return (
        <TouchableOpacity
          activeOpacity={0.85}
          onPress={() => {
            setIsHighlightView(false);
            setPendingFocusChunk(index);
          }}
        >
          <Text
            style={[
              styles.seamlessChunkText,
              chunks.length === 1 ? styles.singleChunkMinHeight : undefined,
            ]}
          >
            {item.text.length > 0
              ? renderHighlightedSegments(item.text, item.charOffset, 'content')
              : 'Note...'}
          </Text>
        </TouchableOpacity>
      );
    }

    // Split the target chunk into [beforeMatchLine, matchLine, afterMatchLine]
    // so we can measure the exact pixel Y offset of the active match line via onLayout!
    const localMatchOffset = Math.max(0, activeMatch.offset - item.charOffset);
    const lineStart =
      localMatchOffset > 0 ? item.text.lastIndexOf('\n', localMatchOffset - 1) + 1 : 0;
    const nextNewline = item.text.indexOf('\n', localMatchOffset + activeMatch.length);
    const lineEnd = nextNewline === -1 ? item.text.length : nextNewline;

    const beforeLine = lineStart > 0 ? item.text.slice(0, lineStart - 1) : null;
    const matchLine = item.text.slice(lineStart, lineEnd);
    const afterLine =
      lineEnd < item.text.length ? item.text.slice(lineEnd + 1) : null;

    const scrollKey = `${jumpSeq}-${activeMatch.offset}`;

    return (
      <TouchableOpacity
        activeOpacity={0.85}
        style={chunks.length === 1 ? styles.singleChunkMinHeight : undefined}
        onPress={() => {
          setIsHighlightView(false);
          setPendingFocusChunk(index);
        }}
      >
        {beforeLine !== null && (
          <Text style={styles.seamlessChunkText}>
            {renderHighlightedSegments(beforeLine, item.charOffset, 'content')}
          </Text>
        )}

        <View
          onLayout={(e) => {
            if (lastScrolledKeyRef.current !== scrollKey) {
              lastScrolledKeyRef.current = scrollKey;
              scrollToActiveMatch(e.nativeEvent.layout.y);
            }
          }}
        >
          <Text style={styles.seamlessChunkText}>
            {renderHighlightedSegments(matchLine, item.charOffset + lineStart, 'content')}
          </Text>
        </View>

        {afterLine !== null && (
          <Text style={styles.seamlessChunkText}>
            {renderHighlightedSegments(afterLine, item.charOffset + lineEnd + 1, 'content')}
          </Text>
        )}
      </TouchableOpacity>
    );
  };

  return (
    <View style={[styles.container, { backgroundColor: note.color || '#ffffff' }]}>
      <View style={styles.topBar}>
        <TouchableOpacity
          style={styles.barBtn}
          onPress={() => {
            autosaveRef.current?.flushNow();
            onClose();
          }}
        >
          <Text style={styles.barBtnText}>← Done</Text>
        </TouchableOpacity>

        <View style={styles.barActions}>
          <TouchableOpacity
            style={[styles.barBtn, showSearchBar ? styles.barBtnActive : undefined]}
            onPress={() => {
              setShowSearchBar((prev) => {
                const next = !prev;
                if (next) {
                  setOpenedFindManually(true);
                  setTimeout(() => editorSearchInputRef.current?.focus(), 40);
                } else {
                  setOpenedFindManually(false);
                  setIsHighlightView(false);
                  setEditorSearchQuery('');
                }
                return next;
              });
            }}
          >
            <Text style={styles.barBtnText}>Find</Text>
          </TouchableOpacity>

          <TouchableOpacity
            style={styles.barBtn}
            onPress={() => {
              autosaveRef.current?.flushNow();
              onToggleSafe({ ...note, title, content });
            }}
          >
            <Text style={styles.barBtnText}>
              {note.lock.inSafe ? '🔓 Out' : '🔒 Safe'}
            </Text>
          </TouchableOpacity>

          <TouchableOpacity
            style={styles.barBtn}
            onPress={() => {
              autosaveRef.current?.flushNow();
              onShareToDesktop({ ...note, title, content });
            }}
          >
            <Text style={styles.barBtnText}>💻 PC</Text>
          </TouchableOpacity>
        </View>
      </View>

      {isHighlightView && isEditorSearchActive ? (
        <TouchableOpacity
          activeOpacity={0.85}
          onPress={() => setIsHighlightView(false)}
          style={styles.titleHighlightWrap}
        >
          <Text style={styles.titleHighlightText}>
            {title
              ? renderHighlightedSegments(title, 0, 'title')
              : 'Untitled'}
          </Text>
        </TouchableOpacity>
      ) : (
        <TextInput
          style={styles.titleInput}
          placeholder="Title"
          placeholderTextColor="#94a3b8"
          value={title}
          onChangeText={(nextTitle) => {
            setTitle(nextTitle);
            autosaveRef.current?.scheduleSave(note.id, nextTitle, content);
          }}
        />
      )}

      <View style={styles.statsStrip}>
        <Text style={styles.statsText}>
          {stats.totalChars.toLocaleString()} chars • {stats.totalWords.toLocaleString()} words •
          Auto-saves on exit
        </Text>
        <TouchableOpacity style={styles.stressChip} onPress={handleAddStressTest}>
          <Text style={styles.stressChipText}>+250K Chars</Text>
        </TouchableOpacity>
      </View>

      {showSearchBar && (
        <View style={styles.editorSearchBar}>
          <View style={styles.editorSearchRow}>
            <TextInput
              ref={editorSearchInputRef}
              style={styles.editorSearchInput}
              placeholder="Exact match in note (including spaces)..."
              placeholderTextColor="#94a3b8"
              autoCapitalize="none"
              autoCorrect={false}
              spellCheck={false}
              value={editorSearchQuery}
              onChangeText={(txt) => {
                setEditorSearchQuery(txt);
                setActiveMatchIndex(0);
                setIsHighlightView(isSearchQueryActive(txt));
                setJumpSeq((s) => s + 1);
              }}
            />

            <TouchableOpacity
              style={[
                styles.caseToggleBtn,
                editorCaseSensitive ? styles.caseToggleBtnActive : undefined,
              ]}
              onPress={() => {
                setEditorCaseSensitive((v) => !v);
                setActiveMatchIndex(0);
                setJumpSeq((s) => s + 1);
              }}
            >
              <Text
                style={[
                  styles.caseToggleText,
                  editorCaseSensitive ? styles.caseToggleTextActive : undefined,
                ]}
              >
                Aa
              </Text>
            </TouchableOpacity>
          </View>

          <View style={styles.editorSearchNavRow}>
            <Text style={styles.editorMatchCountText}>
              {isEditorSearchActive
                ? editorSearch.totalCount > 0
                  ? `Match ${clampedMatchIndex + 1} of ${editorSearch.totalCount.toLocaleString()} (${formatMatchCountLabel(editorSearch.totalCount)})`
                  : '0 matches'
                : 'Type exact text to find'}
            </Text>

            <View style={styles.editorSearchNavBtns}>
              <TouchableOpacity
                style={styles.navChip}
                disabled={editorSearch.matches.length === 0}
                onPress={() => stepMatch(-1)}
              >
                <Text style={styles.navChipText}>▲</Text>
              </TouchableOpacity>

              <TouchableOpacity
                style={styles.navChip}
                disabled={editorSearch.matches.length === 0}
                onPress={() => stepMatch(1)}
              >
                <Text style={styles.navChipText}>▼</Text>
              </TouchableOpacity>

              {isHighlightView && isEditorSearchActive && (
                <TouchableOpacity
                  style={styles.editModeChip}
                  onPress={() => setIsHighlightView(false)}
                >
                  <Text style={styles.editModeChipText}>Edit</Text>
                </TouchableOpacity>
              )}

              <TouchableOpacity
                style={styles.navChip}
                onPress={() => {
                  setShowSearchBar(false);
                  setOpenedFindManually(false);
                  setIsHighlightView(false);
                  setEditorSearchQuery('');
                }}
              >
                <Text style={styles.navChipText}>✕</Text>
              </TouchableOpacity>
            </View>
          </View>

          {isHighlightView && isEditorSearchActive && (
            <Text style={styles.highlightHintText}>
              Showing highlighted matches — tap anywhere in the note to edit.
            </Text>
          )}
        </View>
      )}

      <FlatList
        ref={flatListRef}
        data={chunks}
        keyExtractor={(item) => item.id}
        style={styles.editorList}
        contentContainerStyle={styles.editorListContent}
        keyboardShouldPersistTaps="handled"
        initialNumToRender={6}
        maxToRenderPerBatch={8}
        windowSize={7}
        onScrollToIndexFailed={(info) => {
          const approxOffset = info.averageItemLength * info.index;
          flatListRef.current?.scrollToOffset({
            offset: approxOffset,
            animated: false,
          });
          setTimeout(() => {
            flatListRef.current?.scrollToIndex({
              index: info.index,
              animated: false,
              viewPosition: 0.15,
            });
          }, 100);
        }}
        renderItem={({ item, index }) =>
          isHighlightView && isEditorSearchActive ? (
            renderHighlightedChunk(item, index)
          ) : (
            <TextInput
              ref={(el) => {
                chunkInputRefs.current[index] = el;
              }}
              multiline
              scrollEnabled={false}
              underlineColorAndroid="transparent"
              style={[
                styles.seamlessChunkInput,
                chunks.length === 1 ? styles.singleChunkMinHeight : undefined,
              ]}
              placeholder={index === 0 ? 'Note...' : undefined}
              placeholderTextColor="#94a3b8"
              value={item.text}
              onChangeText={(txt) => handleChunkChange(index, txt)}
            />
          )
        }
      />

      <View style={styles.bottomBar}>
        <TouchableOpacity
          style={styles.snoozeBtn}
          onPress={() => {
            autosaveRef.current?.flushNow();
            onSnoozeDelete(
              { ...note, title, content },
              Date.now() + SNOOZE_DELETE_PRESETS[0].durationMs
            );
            onClose();
          }}
        >
          <Text style={styles.snoozeBtnText}>⏰ Snooze Delete (15s Demo)</Text>
        </TouchableOpacity>

        <TouchableOpacity
          style={styles.deleteBtn}
          onPress={() => {
            autosaveRef.current?.flushNow();
            onSoftDelete({ ...note, title, content });
            onClose();
          }}
        >
          <Text style={styles.deleteBtnText}>🗑️ Delete</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1 },
  topBar: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingTop: 8,
    paddingBottom: 10,
    borderBottomWidth: 1,
    borderColor: 'rgba(15, 23, 42, 0.08)',
  },
  barActions: { flexDirection: 'row', gap: 6 },
  barBtn: {
    paddingVertical: 6,
    paddingHorizontal: 10,
    backgroundColor: 'rgba(15, 23, 42, 0.06)',
    borderRadius: 8,
  },
  barBtnActive: {
    backgroundColor: '#fef3c7',
  },
  barBtnText: { fontSize: 13, fontWeight: '600', color: '#0f172a' },
  titleInput: {
    fontSize: 21,
    fontWeight: '700',
    color: '#0f172a',
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 8,
  },
  titleHighlightWrap: {
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 8,
  },
  titleHighlightText: {
    fontSize: 21,
    fontWeight: '700',
    color: '#0f172a',
  },
  statsStrip: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 6,
    borderBottomWidth: 1,
    borderColor: 'rgba(15, 23, 42, 0.06)',
  },
  statsText: { fontSize: 11, color: '#64748b' },
  stressChip: {
    backgroundColor: 'rgba(37, 99, 235, 0.12)',
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
  },
  stressChipText: { fontSize: 11, fontWeight: '600', color: '#1d4ed8' },
  editorSearchBar: {
    backgroundColor: '#fffbeb',
    borderBottomWidth: 1,
    borderColor: '#fde68a',
    paddingHorizontal: 14,
    paddingVertical: 8,
    gap: 6,
  },
  editorSearchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  editorSearchInput: {
    flex: 1,
    backgroundColor: '#ffffff',
    borderWidth: 1,
    borderColor: '#fcd34d',
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
    fontSize: 14,
    color: '#0f172a',
  },
  caseToggleBtn: {
    paddingHorizontal: 9,
    paddingVertical: 6,
    borderRadius: 7,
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
  editorSearchNavRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  editorMatchCountText: {
    fontSize: 12,
    fontWeight: '600',
    color: '#92400e',
    flex: 1,
  },
  editorSearchNavBtns: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  navChip: {
    backgroundColor: '#fef3c7',
    borderWidth: 1,
    borderColor: '#fcd34d',
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 6,
  },
  navChipText: {
    fontSize: 12,
    fontWeight: '700',
    color: '#92400e',
  },
  editModeChip: {
    backgroundColor: '#2563eb',
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 6,
  },
  editModeChipText: {
    fontSize: 12,
    fontWeight: '700',
    color: '#ffffff',
  },
  highlightHintText: {
    fontSize: 11,
    color: '#b45309',
  },
  editorList: {
    flex: 1,
  },
  editorListContent: {
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 48,
    flexGrow: 1,
  },
  seamlessChunkInput: {
    width: '100%',
    fontSize: 16,
    lineHeight: 24,
    color: '#0f172a',
    backgroundColor: 'transparent',
    borderWidth: 0,
    padding: 0,
    paddingTop: 0,
    paddingBottom: 0,
    margin: 0,
    textAlignVertical: 'top',
  },
  seamlessChunkText: {
    width: '100%',
    fontSize: 16,
    lineHeight: 24,
    color: '#0f172a',
  },
  inlineMatchHighlight: {
    backgroundColor: '#fde047',
    color: '#0f172a',
    fontWeight: '700',
  },
  inlineMatchHighlightActive: {
    backgroundColor: '#fb923c',
    color: '#0f172a',
    fontWeight: '700',
  },
  singleChunkMinHeight: {
    minHeight: 360,
  },
  bottomBar: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    padding: 12,
    borderTopWidth: 1,
    borderColor: 'rgba(15, 23, 42, 0.08)',
    backgroundColor: 'rgba(255, 255, 255, 0.9)',
  },
  snoozeBtn: {
    backgroundColor: '#fef3c7',
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderRadius: 8,
  },
  snoozeBtnText: { color: '#92400e', fontWeight: '600', fontSize: 13 },
  deleteBtn: {
    backgroundColor: '#fee2e2',
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderRadius: 8,
  },
  deleteBtnText: { color: '#b91c1c', fontWeight: '600', fontSize: 13 },
});
