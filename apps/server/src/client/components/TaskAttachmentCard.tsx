/**
 * Drive-style attachment cards adapted from handlemotion/omni's storage FileCard & FilePage.
 * Renders square live previews (miniature doc page, spreadsheet grid, image thumbnail, or file)
 * with crisp 1px borders, zero drop shadows, and a two-line caption below.
 */

import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import type { TaskArtifact, TaskArtifactKind, TaskArtifactSummary } from '@eevee/shared';
import { api } from '../api.js';

const MINI: Record<'title' | 'body' | 'cell', CSSProperties> = {
  title: { fontSize: '6.5cqw', lineHeight: 1.3 },
  body: { fontSize: '4.6cqw', lineHeight: 1.65 },
  cell: { fontSize: '5.4cqw', lineHeight: 1.5 },
};
const MARGIN: CSSProperties = { padding: '10cqw' };

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb < 10 ? 1 : 0)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

function artifactTypeLabel(kind: TaskArtifactKind, mimeType?: string | null, title?: string): string {
  if (title) {
    const match = /\.([a-z0-9]{2,5})$/i.exec(title.trim());
    if (match) return match[1]!.toUpperCase();
  }
  if (mimeType) {
    if (mimeType.includes('png')) return 'PNG';
    if (mimeType.includes('jpeg') || mimeType.includes('jpg')) return 'JPG';
    if (mimeType.includes('webp')) return 'WEBP';
    if (mimeType.includes('svg')) return 'SVG';
    if (mimeType.includes('csv')) return 'CSV';
    if (mimeType.includes('markdown')) return 'MD';
    if (mimeType.includes('pdf')) return 'PDF';
  }
  switch (kind) {
    case 'doc':
      return 'DOC';
    case 'table':
      return 'TABLE';
    case 'image':
      return 'IMG';
    case 'file':
      return 'FILE';
  }
}

interface DocLine {
  kind: 'heading' | 'bullet' | 'text';
  text: string;
}

function parseDocPreview(content: string, fallbackTitle: string): { title: string; body: DocLine[] } {
  const rawLines = content.split(/\r?\n/).slice(0, 40);
  let title = fallbackTitle;
  const body: DocLine[] = [];

  for (let i = 0; i < rawLines.length; i++) {
    const trimmed = rawLines[i]!.trim();
    if (!trimmed) continue;
    const h1 = /^#\s+(.+)$/.exec(trimmed);
    if (h1 && body.length === 0 && title === fallbackTitle) {
      title = h1[1]!.replace(/[*_`]/g, '').trim();
      continue;
    }
    const heading = /^#{1,6}\s+(.+)$/.exec(trimmed);
    if (heading) {
      body.push({ kind: 'heading', text: heading[1]!.replace(/[*_`]/g, '').trim() });
      continue;
    }
    const bullet = /^[-*•]\s+(.+)$/.exec(trimmed);
    if (bullet) {
      body.push({ kind: 'bullet', text: bullet[1]!.replace(/[*_`]/g, '').trim() });
      continue;
    }
    body.push({ kind: 'text', text: trimmed.replace(/[*_`]/g, '') });
    if (body.length >= 14) break;
  }

  return { title, body };
}

function parseTablePreview(content: string): string[][] {
  const lines = content
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  // Markdown pipe table
  const pipeLines = lines.filter((l) => l.includes('|') && !/^\|?[\s:-]+\|[\s|:-]*$/.test(l));
  if (pipeLines.length >= 2) {
    return pipeLines.slice(0, 10).map((line) =>
      line
        .replace(/^\|/, '')
        .replace(/\|$/, '')
        .split('|')
        .map((c) => c.replace(/[*_`]/g, '').trim())
        .slice(0, 5),
    );
  }

  // Fallback CSV
  return lines.slice(0, 10).map((line) =>
    line
      .split(',')
      .map((c) => c.trim().replace(/^"|"$/g, ''))
      .slice(0, 5),
  );
}

function FileGlyph({ kind }: { kind: TaskArtifactKind }) {
  if (kind === 'table') {
    return (
      <svg aria-hidden="true" className="size-7 text-[var(--muted)]" viewBox="0 0 16 16" fill="none">
        <rect x="2" y="2.5" width="12" height="11" rx="2" stroke="currentColor" strokeWidth="1.3" />
        <path d="M2 6H14M6.5 6V13.5M10.5 6V13.5M2 9.75H14" stroke="currentColor" strokeWidth="1.1" />
      </svg>
    );
  }
  if (kind === 'image') {
    return (
      <svg aria-hidden="true" className="size-7 text-[var(--muted)]" viewBox="0 0 16 16" fill="none">
        <rect x="2" y="2.5" width="12" height="11" rx="2" stroke="currentColor" strokeWidth="1.3" />
        <circle cx="5.5" cy="6" r="1.15" fill="currentColor" />
        <path
          d="M2.5 11.5L6 8.3L8.6 10.6L10.8 8.7L13.5 11.5"
          stroke="currentColor"
          strokeWidth="1.25"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  return (
    <svg aria-hidden="true" className="size-7 text-[var(--muted)]" viewBox="0 0 16 16" fill="none">
      <path
        d="M4.2 2H9.6L12.5 4.9V13C12.5 13.55 12.05 14 11.5 14H4.2C3.65 14 3.2 13.55 3.2 13V3C3.2 2.45 3.65 2 4.2 2Z"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
      <path d="M5.5 7.5H10.2M5.5 10.2H8.8" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  );
}

function DocMiniPage({ content, title }: { content: string; title: string }) {
  const page = useMemo(() => parseDocPreview(content, title), [content, title]);
  return (
    <div aria-hidden="true" className="absolute inset-0 @container overflow-hidden bg-[var(--card-bg)]">
      <div style={MARGIN}>
        <p style={MINI.title} className="m-0 truncate font-medium text-[var(--ink)]">
          {page.title}
        </p>
        <div style={{ ...MINI.body, marginTop: '3cqw' }}>
          {page.body.map((line, i) => (
            <p
              key={i}
              className={`m-0 truncate ${
                line.kind === 'heading' ? 'mt-[2cqw] font-medium text-[var(--ink)]' : 'text-[var(--muted)]'
              }`}
            >
              {line.kind === 'bullet' ? `• ${line.text}` : line.text || '\u00a0'}
            </p>
          ))}
        </div>
      </div>
    </div>
  );
}

function TableMiniPage({ content }: { content: string }) {
  const rows = useMemo(() => parseTablePreview(content), [content]);
  if (rows.length === 0) return <FileGlyph kind="table" />;
  return (
    <div aria-hidden="true" className="absolute inset-0 @container overflow-hidden bg-[var(--card-bg)]">
      <table style={{ ...MINI.cell, width: '175cqw' }} className="table-fixed border-collapse">
        <tbody>
          {rows.map((row, r) => (
            <tr
              key={r}
              className={r === 0 ? 'bg-[var(--row-hover)] font-medium text-[var(--ink)]' : 'text-[var(--muted)]'}
            >
              {row.map((cell, c) => (
                <td
                  key={c}
                  style={{ padding: '2.4cqw 3.4cqw' }}
                  className="truncate border-e border-b border-[var(--row-divider)] tabular-nums"
                >
                  {cell || '\u00a0'}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function PlainMiniPage({ content }: { content: string }) {
  const lines = useMemo(() => content.split(/\r?\n/).slice(0, 16), [content]);
  return (
    <div aria-hidden="true" className="absolute inset-0 @container overflow-hidden bg-[var(--card-bg)]">
      <div style={{ ...MARGIN, ...MINI.body }} className="text-[var(--muted)]">
        {lines.map((line, i) => (
          <p key={i} className="m-0 truncate whitespace-pre font-mono">
            {line || '\u00a0'}
          </p>
        ))}
      </div>
    </div>
  );
}

function AttachmentCard({
  taskId,
  summary,
  cached,
  onLoaded,
  onOpen,
}: {
  taskId: string;
  summary: TaskArtifactSummary;
  cached?: TaskArtifact;
  onLoaded: (artifact: TaskArtifact) => void;
  onOpen: () => void;
}) {
  const onLoadedRef = useRef(onLoaded);
  onLoadedRef.current = onLoaded;
  const [imgFailed, setImgFailed] = useState(false);
  const hasCached = Boolean(cached);

  useEffect(() => {
    if (hasCached) return;
    let cancelled = false;
    api<{ artifact?: TaskArtifact }>(
      `/v1/tasks/${encodeURIComponent(taskId)}/artifacts/${encodeURIComponent(summary.id)}`,
    )
      .then((res) => {
        if (!cancelled && res.artifact) onLoadedRef.current(res.artifact);
      })
      .catch(() => {
        // Leave fallback glyph if preview fetch fails.
      });
    return () => {
      cancelled = true;
    };
  }, [taskId, summary.id, hasCached]);

  const isValidImageSrc =
    cached?.kind === 'image' &&
    !imgFailed &&
    (cached.content.startsWith('data:image/') || /^https?:\/\//i.test(cached.content));

  const typeLabel = artifactTypeLabel(summary.kind, summary.mimeType, summary.title);
  const sizeLabel = cached ? formatBytes(cached.content.length) : null;

  return (
    <button
      type="button"
      onClick={onOpen}
      className="group flex min-w-0 cursor-pointer flex-col items-stretch gap-2 rounded-[12px] border-0 bg-transparent p-1.5 text-left transition-[background-color,transform] duration-150 ease-out hover:bg-[var(--row-hover)] active:scale-[0.99]"
    >
      <div className="relative flex aspect-square items-center justify-center overflow-hidden rounded-[9px] border border-[var(--card-border)] bg-[var(--card-bg)]">
        {isValidImageSrc ? (
          <img
            src={cached.content}
            alt={summary.title}
            draggable={false}
            onError={() => setImgFailed(true)}
            className="absolute inset-0 size-full object-cover"
          />
        ) : cached && summary.kind === 'doc' ? (
          <DocMiniPage content={cached.content} title={summary.title} />
        ) : cached && summary.kind === 'table' ? (
          <TableMiniPage content={cached.content} />
        ) : cached && summary.kind === 'file' ? (
          <PlainMiniPage content={cached.content} />
        ) : (
          <FileGlyph kind={summary.kind} />
        )}
      </div>

      <div className="flex min-w-0 flex-col gap-0.5 px-0.5">
        <span className="truncate text-[13px] leading-snug font-medium text-[var(--ink)]">
          {summary.title}
        </span>
        <span className="truncate text-[11.5px] leading-snug tabular-nums text-[var(--muted)]">
          {sizeLabel ? `${sizeLabel} · ${typeLabel}` : typeLabel}
        </span>
      </div>
    </button>
  );
}

export function TaskAttachmentGrid({
  taskId,
  artifacts,
  loadedArtifacts,
  onArtifactLoaded,
  onSelectArtifact,
}: {
  taskId: string;
  artifacts: readonly TaskArtifactSummary[];
  loadedArtifacts: Record<string, TaskArtifact>;
  onArtifactLoaded: (artifact: TaskArtifact) => void;
  onSelectArtifact: (artifactId: string) => void;
}) {
  return (
    <div
      data-testid="task-attachments-grid"
      className="-mx-1.5 grid grid-cols-[repeat(auto-fill,minmax(8.75rem,1fr))] gap-x-2.5 gap-y-3"
    >
      {artifacts.map((art) => (
        <AttachmentCard
          key={art.id}
          taskId={taskId}
          summary={art}
          cached={loadedArtifacts[art.id]}
          onLoaded={onArtifactLoaded}
          onOpen={() => onSelectArtifact(art.id)}
        />
      ))}
    </div>
  );
}
