import { Note } from './types';

export type ExportFileFormat = 'md' | 'txt' | 'html' | 'json';

export interface ExportedNoteArtifact {
  fileName: string;
  mimeType: string;
  content: string;
}

export function sanitizeFileName(title: string): string {
  const base = (title || 'untitled-note')
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return base || 'untitled-note';
}

export function formatNoteForClipboard(note: Note, includeTitle = true): string {
  if (!includeTitle || !note.title.trim()) {
    return note.content;
  }
  return `# ${note.title}\n\n${note.content}`;
}

export function exportNoteToFileArtifact(
  note: Note,
  format: ExportFileFormat
): ExportedNoteArtifact {
  const safeBase = sanitizeFileName(note.title);

  switch (format) {
    case 'md': {
      const yamlTags = note.tags.length > 0 ? `[${note.tags.map((t) => `"${t}"`).join(', ')}]` : '[]';
      const md = [
        '---',
        `title: "${note.title.replace(/"/g, '\\"')}"`,
        `id: "${note.id}"`,
        `updatedAt: "${new Date(note.updatedAt).toISOString()}"`,
        `hlcTimestamp: "${note.hlcTimestamp}"`,
        `tags: ${yamlTags}`,
        '---',
        '',
        `# ${note.title || 'Untitled Note'}`,
        '',
        note.content,
      ].join('\n');
      return {
        fileName: `${safeBase}.md`,
        mimeType: 'text/markdown;charset=utf-8',
        content: md,
      };
    }
    case 'txt': {
      const txt = `${note.title || 'Untitled Note'}\n${'='.repeat(
        Math.max(10, (note.title || 'Untitled Note').length)
      )}\n\n${note.content}\n`;
      return {
        fileName: `${safeBase}.txt`,
        mimeType: 'text/plain;charset=utf-8',
        content: txt,
      };
    }
    case 'html': {
      const escapedBody = note.content
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
      const escapedTitle = (note.title || 'Untitled Note')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
      const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${escapedTitle} — AOKnotes Export</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 820px; margin: 2rem auto; padding: 0 1rem; line-height: 1.6; color: #1e293b; }
    h1 { border-bottom: 1px solid #e2e8f0; padding-bottom: 0.5rem; }
    pre { white-space: pre-wrap; word-wrap: break-word; font-family: inherit; }
  </style>
</head>
<body>
  <h1>${escapedTitle}</h1>
  <pre>${escapedBody}</pre>
</body>
</html>`;
      return {
        fileName: `${safeBase}.html`,
        mimeType: 'text/html;charset=utf-8',
        content: html,
      };
    }
    case 'json': {
      const json = JSON.stringify(
        {
          schema: 'aoknotes-export-v1',
          exportedAt: Date.now(),
          note,
        },
        null,
        2
      );
      return {
        fileName: `${safeBase}.aok.json`,
        mimeType: 'application/json;charset=utf-8',
        content: json,
      };
    }
  }
}

export interface ParsedExternalMarkdownNote {
  id: string;
  title: string;
  content: string;
  tags: string[];
  updatedAt?: number;
  frontmatterHlc?: string;
  hasFrontmatter: boolean;
}

/**
 * Parses a `.aok.json` file (either wrapped in `{ schema: 'aoknotes-export-v1', note }` or a raw `Note` object).
 */
export function parseNoteFromJsonArtifact(rawJson: string): Note | null {
  try {
    const parsed = JSON.parse(rawJson) as { note?: Note; id?: string; content?: string };
    const candidate = parsed && typeof parsed.note === 'object' ? parsed.note : (parsed as unknown as Note);
    if (!candidate || typeof candidate.id !== 'string' || typeof candidate.content !== 'string') {
      return null;
    }
    return candidate;
  } catch {
    return null;
  }
}

/**
 * Parses a `.md` file from the mirrored `AOKnotes` vault folder.
 * Supports both AOKnotes YAML-frontmatter Markdown files AND plain external `.md` files created in
 * 3rd-party editors (Obsidian, VS Code, Markor, iA Writer, Google Drive, etc.).
 */
export function parseNoteFromMarkdownArtifact(
  rawMarkdown: string,
  fallbackFileName = 'external-note.md'
): ParsedExternalMarkdownNote {
  const normalized = rawMarkdown.replace(/\r\n/g, '\n');
  let hasFrontmatter = false;
  let frontmatterBlock = '';
  let body = normalized;

  if (normalized.startsWith('---\n')) {
    const closingIdx = normalized.indexOf('\n---\n', 4);
    if (closingIdx !== -1) {
      hasFrontmatter = true;
      frontmatterBlock = normalized.slice(4, closingIdx);
      body = normalized.slice(closingIdx + 5);
    }
  }

  let id = '';
  let title = '';
  let updatedAt: number | undefined;
  let frontmatterHlc: string | undefined;
  let tags: string[] = [];

  if (hasFrontmatter) {
    for (const line of frontmatterBlock.split('\n')) {
      const colonIdx = line.indexOf(':');
      if (colonIdx === -1) continue;
      const key = line.slice(0, colonIdx).trim();
      const rawVal = line.slice(colonIdx + 1).trim();
      const unquoted = rawVal.replace(/^"(.*)"$/, '$1').replace(/\\"/g, '"');

      if (key === 'id') {
        id = unquoted;
      } else if (key === 'title') {
        title = unquoted;
      } else if (key === 'hlcTimestamp') {
        frontmatterHlc = unquoted;
      } else if (key === 'updatedAt') {
        const ts = Date.parse(unquoted);
        if (!Number.isNaN(ts)) {
          updatedAt = ts;
        }
      } else if (key === 'tags') {
        try {
          const parsedTags = JSON.parse(rawVal);
          if (Array.isArray(parsedTags)) {
            tags = parsedTags.map((t) => String(t));
          }
        } catch {
          // ignore malformed tags array
        }
      }
    }
  }

  // Strip the leading empty line + `# <Title>` header that exportNoteToFileArtifact generates
  // so round-tripping an external edit doesn't duplicate the H1 heading inside note.content.
  let workingBody = body.replace(/^\n+/, '');
  if (workingBody.startsWith('# ')) {
    const firstNewline = workingBody.indexOf('\n');
    const headingLine =
      firstNewline === -1 ? workingBody.slice(2).trim() : workingBody.slice(2, firstNewline).trim();

    if (!hasFrontmatter && !title) {
      title = headingLine;
    }

    const expectedHeading = title || 'Untitled Note';
    if (headingLine === expectedHeading || !hasFrontmatter) {
      workingBody =
        firstNewline === -1 ? '' : workingBody.slice(firstNewline + 1).replace(/^\n/, '');
    }
  } else {
    workingBody = body;
  }

  const cleanStem = fallbackFileName.replace(/\.(md|markdown|txt)$/i, '');
  if (!title) {
    title = cleanStem.replace(/[-_]+/g, ' ').trim() || 'Imported Note';
  }
  if (!id) {
    id = `ext-md-${sanitizeFileName(cleanStem)}`;
  }

  return {
    id,
    title,
    content: workingBody,
    tags,
    updatedAt,
    frontmatterHlc,
    hasFrontmatter,
  };
}
