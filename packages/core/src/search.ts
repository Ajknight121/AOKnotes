import { DocumentBlock } from './chunkedDocument';
import { Note } from './types';

export interface ExactSearchOptions {
  /**
   * When true, letter case must match exactly.
   * Defaults to false (exact contiguous character matching including spaces, case-insensitive).
   */
  caseSensitive?: boolean;
  /** Target maximum character length for generated content preview snippets (default: 180). */
  previewMaxLength?: number;
  /** Leading characters of context to show before the first match in the preview (default: 45). */
  previewContextBefore?: number;
}

export interface TextHighlightSegment {
  text: string;
  isMatch: boolean;
  /** 0-based match index within the scanned text/snippet when isMatch is true */
  matchIndex?: number;
}

export interface NoteSearchResult {
  note: Note;
  /** Total non-overlapping exact matches across title and content */
  totalMatches: number;
  /** Exact match count inside note.title */
  titleMatchCount: number;
  /** Exact match count inside note.content */
  contentMatchCount: number;
  /** Character offset of the first match in note.title, or -1 if none */
  firstTitleMatchOffset: number;
  /** Character offset of the first match in note.content, or -1 if none */
  firstContentMatchOffset: number;
  /** Highlight segments for note.title */
  titleSegments: TextHighlightSegment[];
  /** Highlight segments for the contextual preview of note.content */
  previewSegments: TextHighlightSegment[];
  /** True when content was trimmed before the preview snippet */
  previewHasLeadingEllipsis: boolean;
  /** True when content was trimmed after the preview snippet */
  previewHasTrailingEllipsis: boolean;
}

export interface EditorMatchLocation {
  /** 0-based global match index across title (first) and content (second) */
  index: number;
  field: 'title' | 'content';
  /** Character offset inside `title` or `content` */
  offset: number;
  /** Exact matched substring length */
  length: number;
}

/**
 * Exact search is active whenever the query contains at least 1 character,
 * including spaces or whitespace-only queries (never trimmed).
 */
export function isSearchQueryActive(query: string): boolean {
  return query.length > 0;
}

/**
 * Counts non-overlapping exact substring occurrences without allocating an offset array,
 * keeping search instant even on 1,000,000+ character notes.
 */
export function countExactMatches(
  text: string,
  query: string,
  caseSensitive = false
): { count: number; firstOffset: number } {
  if (!query || query.length === 0 || !text || text.length < query.length) {
    return { count: 0, firstOffset: -1 };
  }

  const haystack = caseSensitive ? text : text.toLowerCase();
  const needle = caseSensitive ? query : query.toLowerCase();
  const step = needle.length;
  if (step === 0) {
    return { count: 0, firstOffset: -1 };
  }

  let count = 0;
  let firstOffset = -1;
  let pos = 0;

  while (pos <= haystack.length - step) {
    const found = haystack.indexOf(needle, pos);
    if (found === -1) break;
    if (firstOffset === -1) {
      firstOffset = found;
    }
    count++;
    pos = found + step;
  }

  return { count, firstOffset };
}

/**
 * Returns character offsets of non-overlapping exact matches in `text`.
 * Optionally caps the returned list at `maxResults` while still returning exact matches in order.
 */
export function findExactMatchOffsets(
  text: string,
  query: string,
  caseSensitive = false,
  maxResults = Number.POSITIVE_INFINITY
): number[] {
  if (!query || query.length === 0 || !text || text.length < query.length) {
    return [];
  }

  const haystack = caseSensitive ? text : text.toLowerCase();
  const needle = caseSensitive ? query : query.toLowerCase();
  const step = needle.length;
  if (step === 0) return [];

  const offsets: number[] = [];
  let pos = 0;

  while (pos <= haystack.length - step && offsets.length < maxResults) {
    const found = haystack.indexOf(needle, pos);
    if (found === -1) break;
    offsets.push(found);
    pos = found + step;
  }

  return offsets;
}

/**
 * Splits `text` into alternating non-match and exact-match highlight segments,
 * preserving the original characters and exact whitespace.
 */
export function splitTextIntoHighlightSegments(
  text: string,
  query: string,
  caseSensitive = false,
  startingMatchIndex = 0
): TextHighlightSegment[] {
  if (!text) return [];
  if (!query || query.length === 0) {
    return [{ text, isMatch: false }];
  }

  const haystack = caseSensitive ? text : text.toLowerCase();
  const needle = caseSensitive ? query : query.toLowerCase();
  const step = needle.length;
  if (step === 0 || haystack.length < step) {
    return [{ text, isMatch: false }];
  }

  // Guard against rare Unicode case-folding length changes
  const useDirectOffsets = haystack.length === text.length;
  const source = useDirectOffsets ? text : haystack;

  const segments: TextHighlightSegment[] = [];
  let cursor = 0;
  let matchCounter = startingMatchIndex;

  while (cursor <= haystack.length - step) {
    const found = haystack.indexOf(needle, cursor);
    if (found === -1) break;
    if (found > cursor) {
      segments.push({
        text: source.slice(cursor, found),
        isMatch: false,
      });
    }
    segments.push({
      text: source.slice(found, found + step),
      isMatch: true,
      matchIndex: matchCounter++,
    });
    cursor = found + step;
  }

  if (cursor < source.length) {
    segments.push({
      text: source.slice(cursor),
      isMatch: false,
    });
  }

  return segments;
}

/**
 * Generates a contextual preview snippet centered around the first exact match in `content`,
 * highlighting all exact matches visible inside that snippet.
 */
export function buildMatchPreview(
  content: string,
  query: string,
  options: ExactSearchOptions = {}
): {
  segments: TextHighlightSegment[];
  hasLeadingEllipsis: boolean;
  hasTrailingEllipsis: boolean;
} {
  const caseSensitive = options.caseSensitive ?? false;
  const maxLength = options.previewMaxLength ?? 180;
  const contextBefore = options.previewContextBefore ?? 45;

  if (!content) {
    return {
      segments: [],
      hasLeadingEllipsis: false,
      hasTrailingEllipsis: false,
    };
  }

  if (!isSearchQueryActive(query)) {
    const sliced = content.slice(0, maxLength);
    return {
      segments: [{ text: sliced, isMatch: false }],
      hasLeadingEllipsis: false,
      hasTrailingEllipsis: content.length > maxLength,
    };
  }

  const { firstOffset } = countExactMatches(content, query, caseSensitive);

  if (firstOffset === -1) {
    const sliced = content.slice(0, maxLength);
    return {
      segments: [{ text: sliced, isMatch: false }],
      hasLeadingEllipsis: false,
      hasTrailingEllipsis: content.length > maxLength,
    };
  }

  let snippetStart = Math.max(0, firstOffset - contextBefore);
  const queryContainsNewline = query.includes('\n') || query.includes('\r');

  // Avoid multiple leading blank lines pushing the highlighted match below a 3-line card clamp
  if (!queryContainsNewline && snippetStart < firstOffset) {
    const prefix = content.slice(snippetStart, firstOffset);
    const lastNewline = prefix.lastIndexOf('\n');
    if (lastNewline !== -1) {
      const charsAfterNewline = prefix.length - (lastNewline + 1);
      if (charsAfterNewline >= 8) {
        snippetStart = snippetStart + lastNewline + 1;
      } else {
        const prevNewline = prefix.lastIndexOf('\n', lastNewline - 1);
        if (prevNewline !== -1) {
          snippetStart = snippetStart + prevNewline + 1;
        }
      }
    }
    while (
      snippetStart < firstOffset &&
      (content[snippetStart] === '\n' || content[snippetStart] === '\r')
    ) {
      snippetStart++;
    }
  }

  const minEnd = firstOffset + query.length + 32;
  const snippetEnd = Math.min(content.length, Math.max(snippetStart + maxLength, minEnd));
  const rawSnippet = content.slice(snippetStart, snippetEnd);

  const rawSegments = splitTextIntoHighlightSegments(rawSnippet, query, caseSensitive);
  const segments = queryContainsNewline
    ? rawSegments
    : rawSegments.map((seg) =>
        seg.isMatch
          ? seg
          : {
              ...seg,
              text: seg.text.replace(/\r?\n+/g, ' '),
            }
      );

  return {
    segments,
    hasLeadingEllipsis: snippetStart > 0,
    hasTrailingEllipsis: snippetEnd < content.length,
  };
}

/**
 * Evaluates a single note against an exact search query (title + content).
 * Returns null if the query is empty or the note has zero exact matches.
 */
export function searchNote(
  note: Note,
  query: string,
  options: ExactSearchOptions = {}
): NoteSearchResult | null {
  if (!isSearchQueryActive(query)) return null;

  const caseSensitive = options.caseSensitive ?? false;
  const titleScan = countExactMatches(note.title, query, caseSensitive);
  const contentScan = countExactMatches(note.content, query, caseSensitive);
  const totalMatches = titleScan.count + contentScan.count;

  if (totalMatches === 0) return null;

  const titleSegments = splitTextIntoHighlightSegments(note.title, query, caseSensitive);
  const preview = buildMatchPreview(note.content, query, options);

  return {
    note,
    totalMatches,
    titleMatchCount: titleScan.count,
    contentMatchCount: contentScan.count,
    firstTitleMatchOffset: titleScan.firstOffset,
    firstContentMatchOffset: contentScan.firstOffset,
    titleSegments,
    previewSegments: preview.segments,
    previewHasLeadingEllipsis: preview.hasLeadingEllipsis,
    previewHasTrailingEllipsis: preview.hasTrailingEllipsis,
  };
}

/**
 * Filters a list of notes for exact matches in title or content, preserving order,
 * and returns match counts, offsets, and highlighted preview segments for each match.
 */
export function searchNotes(
  notes: Note[],
  query: string,
  options: ExactSearchOptions = {}
): NoteSearchResult[] {
  if (!isSearchQueryActive(query)) return [];

  const results: NoteSearchResult[] = [];
  for (const note of notes) {
    const match = searchNote(note, query, options);
    if (match) {
      results.push(match);
    }
  }
  return results;
}

/**
 * Formats the matching-instance badge label shown on note previews.
 */
export function formatMatchCountLabel(count: number): string {
  return count === 1 ? '1 match' : `${count.toLocaleString()} matches`;
}

/**
 * Finds all match locations inside an open note (title matches followed by content matches)
 * so editors can jump directly to the first matching instance and step through matches.
 */
export function findEditorMatches(
  title: string,
  content: string,
  query: string,
  caseSensitive = false,
  maxMatches = 10_000
): { matches: EditorMatchLocation[]; totalCount: number } {
  if (!isSearchQueryActive(query)) {
    return { matches: [], totalCount: 0 };
  }

  const titleCountInfo = countExactMatches(title, query, caseSensitive);
  const contentCountInfo = countExactMatches(content, query, caseSensitive);
  const totalCount = titleCountInfo.count + contentCountInfo.count;

  if (totalCount === 0) {
    return { matches: [], totalCount: 0 };
  }

  const matches: EditorMatchLocation[] = [];
  const titleOffsets = findExactMatchOffsets(title, query, caseSensitive, maxMatches);
  for (const offset of titleOffsets) {
    matches.push({
      index: matches.length,
      field: 'title',
      offset,
      length: query.length,
    });
  }

  const remaining = Math.max(0, maxMatches - matches.length);
  if (remaining > 0) {
    const contentOffsets = findExactMatchOffsets(content, query, caseSensitive, remaining);
    for (const offset of contentOffsets) {
      matches.push({
        index: matches.length,
        field: 'content',
        offset,
        length: query.length,
      });
    }
  }

  return { matches, totalCount };
}

/**
 * Binary-searches virtualized DocumentBlocks to find which chunk contains `charOffset`.
 */
export function findChunkIndexForOffset(blocks: DocumentBlock[], charOffset: number): number {
  if (blocks.length === 0) return -1;
  if (charOffset <= 0) return 0;

  let low = 0;
  let high = blocks.length - 1;

  while (low <= high) {
    const mid = (low + high) >>> 1;
    const block = blocks[mid];
    const blockStart = block.charOffset;
    const blockEnd = blockStart + block.text.length;

    if (charOffset < blockStart) {
      high = mid - 1;
    } else if (charOffset > blockEnd) {
      low = mid + 1;
    } else {
      return mid;
    }
  }

  return Math.max(0, Math.min(blocks.length - 1, high));
}
