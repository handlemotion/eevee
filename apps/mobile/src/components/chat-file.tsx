import {
  artifactText,
  CHAT_CARD_PHONE_MAX_WIDTH,
  formatFileSize,
  isMarkdownFile,
  MARKDOWN_CARD,
  markdownPreview,
  MESSAGE_BUBBLE,
  type ChatFileAttachment,
  type TaskArtifact,
} from '@eevee/shared';
import { File, Paths } from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import { useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, View } from 'react-native';
import { api, API_URL, authHeaders, errorMessage } from '@/api/client';
import { useToast } from '@/providers/toast';
import { fonts, useTheme } from '@/theme';
import { parseMarkdown } from '@/utils/chat-text';
import { ArrowDownIcon, FileIcon } from './icons';
import { Txt } from './kit';
import { PressableScale } from './pressable-scale';
import { RichText } from './rich-text';

const markdownCache = new Map<string, string>();

/** The text of a markdown file; `failed` when it cannot be read, or the file is not markdown. */
function useMarkdownText(file: ChatFileAttachment) {
  const path = isMarkdownFile(file)
    ? `/v1/tasks/${encodeURIComponent(file.taskId)}/artifacts/${encodeURIComponent(file.artifactId)}`
    : null;
  const [text, setText] = useState(() => (path ? (markdownCache.get(path) ?? null) : null));
  const [failed, setFailed] = useState(!path);

  useEffect(() => {
    if (!path || text !== null) return;
    let cancelled = false;
    api<{ artifact: TaskArtifact }>(path)
      .then(({ artifact }) => {
        const next = artifactText(artifact.content);
        markdownCache.set(path, next);
        if (!cancelled) setText(next);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [path, text]);

  return { text, failed };
}

/** The first lines of a markdown file, inset in its card and faded out where they are cut. */
function MarkdownPreview({ body, loading }: { body: string; loading: boolean }) {
  const { colors } = useTheme();
  const [clipped, setClipped] = useState(false);
  const blocks = useMemo(() => parseMarkdown(body), [body]);
  return (
    <View
      pointerEvents="none"
      accessibilityElementsHidden
      style={{
        maxHeight: MARKDOWN_CARD.previewMaxHeight,
        ...(loading ? { height: MARKDOWN_CARD.previewMaxHeight } : {}),
        overflow: 'hidden',
        borderRadius: MARKDOWN_CARD.previewRadius,
        borderCurve: 'continuous',
        backgroundColor: colors.eeveeBubble,
      }}
    >
      <View
        onLayout={(e) => setClipped(e.nativeEvent.layout.height > MARKDOWN_CARD.previewMaxHeight + 1)}
        style={{ flexShrink: 0, paddingHorizontal: MARKDOWN_CARD.previewPaddingX, paddingVertical: MARKDOWN_CARD.previewPaddingY }}
      >
        <RichText blocks={blocks} style={{ fontFamily: fonts.regular, fontSize: 15, lineHeight: 21, color: colors.eeveeBubbleText }} />
      </View>
      {clipped ? (
        <View
          style={{
            position: 'absolute',
            left: 0,
            right: 0,
            bottom: 0,
            height: MARKDOWN_CARD.fadeHeight,
            experimental_backgroundImage: `linear-gradient(to bottom, ${colors.eeveeBubble}00, ${colors.eeveeBubble} 90%)`,
          }}
        />
      ) : null}
    </View>
  );
}

function safeCacheFilename(file: ChatFileAttachment): string {
  const base = file.title.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+/, '') || 'attachment';
  const suffix = /\.[a-z0-9]{1,8}$/i.test(base)
    ? ''
    : file.mimeType === 'application/pdf'
      ? '.pdf'
      : '';
  return `${file.id.slice(0, 8)}-${base}${suffix}`;
}

/** A file Eevee sent: a markdown file shows its first lines, any other file is a compact row. Downloads with auth headers and opens QuickLook / Share sheet. */
export function ChatFile({ file }: { file: ChatFileAttachment }) {
  const { colors, scheme } = useTheme();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const markdown = useMarkdownText(file);

  const isPdf = file.mimeType === 'application/pdf' || file.title.toLowerCase().endsWith('.pdf');
  const displayTitle = isPdf ? file.title.replace(/\.pdf$/i, '') : file.title;
  const sizeLabel = formatFileSize(file.sizeBytes);
  const typeLabel = isPdf ? 'PDF' : file.mimeType.split('/')[1]?.toUpperCase().slice(0, 8) || 'FILE';
  const metaText = [typeLabel, sizeLabel].filter(Boolean).join(' · ');

  const openFile = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const url =
        file.url && /^https?:\/\//i.test(file.url)
          ? file.url
          : `${API_URL}/v1/tasks/${encodeURIComponent(file.taskId)}/artifacts/${encodeURIComponent(file.artifactId)}/raw`;
      const dest = new File(Paths.cache, safeCacheFilename(file));
      const downloaded = await File.downloadFileAsync(url, dest, {
        headers: authHeaders(),
        idempotent: true,
      });

      if (await Sharing.isAvailableAsync()) {
        await Sharing.shareAsync(downloaded.uri, {
          mimeType: file.mimeType || 'application/octet-stream',
          dialogTitle: file.title,
        });
      } else if (await File.canPreview(downloaded)) {
        await File.preview(downloaded, { title: file.title, mimeType: file.mimeType });
      }
    } catch (err) {
      toast.error('Could not open file', errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const download = (
    <View
      style={{
        width: 30,
        height: 30,
        borderRadius: 15,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: colors.btnBg,
      }}
    >
      {busy ? (
        <ActivityIndicator size="small" color={colors.muted} />
      ) : (
        <ArrowDownIcon size={15} color={colors.muted} />
      )}
    </View>
  );
  const surface = {
    width: '100%',
    maxWidth: CHAT_CARD_PHONE_MAX_WIDTH,
    borderRadius: MESSAGE_BUBBLE.borderRadius,
    borderCurve: 'continuous',
    borderWidth: 1,
    borderColor: colors.cardBorder,
    backgroundColor: colors.bg,
    overflow: 'hidden',
  } as const;

  if (!markdown.failed) {
    const { title, body } = markdownPreview(markdown.text ?? '', file.title);
    return (
      <PressableScale
        disabled={busy}
        onPress={() => void openFile()}
        accessibilityRole="button"
        accessibilityLabel={`Open ${title}`}
        style={{ ...surface, padding: MARKDOWN_CARD.inset, gap: 8 }}
      >
        <View style={{ minHeight: 36, flexDirection: 'row', alignItems: 'center', gap: 12, paddingLeft: 8, paddingRight: 3 }}>
          <Txt size={17} weight="medium" color="ink" numberOfLines={2} style={{ flex: 1 }}>
            {title}
          </Txt>
          {download}
        </View>
        {markdown.text === null || body ? <MarkdownPreview body={body} loading={markdown.text === null} /> : null}
      </PressableScale>
    );
  }

  return (
    <PressableScale
      disabled={busy}
      onPress={() => void openFile()}
      accessibilityRole="button"
      accessibilityLabel={`Open ${file.title}`}
      style={{
        ...surface,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 12,
        paddingHorizontal: 14,
        paddingVertical: 11,
      }}
    >
      {isPdf ? (
        <View
          style={{
            width: 42,
            height: 54,
            marginTop: 2,
            marginBottom: -14,
            borderTopLeftRadius: 8,
            borderTopRightRadius: 8,
            borderCurve: 'continuous',
            borderWidth: 1,
            borderBottomWidth: 0,
            borderColor: colors.cardBorder,
            backgroundColor: scheme === 'dark' ? '#2a2a2e' : '#fafafa',
            paddingHorizontal: 7,
            paddingTop: 9,
            gap: 5,
          }}
        >
          <View style={{ height: 2.5, width: '48%', borderRadius: 1.5, backgroundColor: scheme === 'dark' ? 'rgba(255,105,97,0.85)' : 'rgba(229,72,77,0.85)' }} />
          <View style={{ height: 2, width: '100%', borderRadius: 1, backgroundColor: scheme === 'dark' ? 'rgba(255,255,255,0.16)' : 'rgba(0,0,0,0.13)' }} />
          <View style={{ height: 2, width: '78%', borderRadius: 1, backgroundColor: scheme === 'dark' ? 'rgba(255,255,255,0.16)' : 'rgba(0,0,0,0.13)' }} />
        </View>
      ) : (
        <View
          style={{
            width: 36,
            height: 36,
            borderRadius: 10,
            borderCurve: 'continuous',
            alignItems: 'center',
            justifyContent: 'center',
            backgroundColor: colors.btnBg,
          }}
        >
          <FileIcon size={18} color={colors.muted} />
        </View>
      )}

      <View style={{ flex: 1, gap: 2 }}>
        <Txt size={14} weight="medium" color="ink" numberOfLines={1}>
          {displayTitle}
        </Txt>
        <Txt size={12} color="muted" numberOfLines={1}>
          {metaText}
        </Txt>
      </View>

      {download}
    </PressableScale>
  );
}
