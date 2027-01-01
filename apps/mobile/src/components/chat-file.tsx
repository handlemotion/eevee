import {
  ARCHIVE_ART,
  artifactText,
  CHAT_CARD_PHONE_MAX_WIDTH,
  describeChatFile,
  isMarkdownFile,
  MARKDOWN_CARD,
  markdownPreview,
  MESSAGE_BUBBLE,
  type ChatFileAttachment,
  type FilePageTone,
  type TaskArtifact,
} from '@eevee/shared';
import { File, Paths } from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import { useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, View } from 'react-native';
import Svg, { Defs, LinearGradient, Path, Stop } from 'react-native-svg';
import { api, API_URL, authHeaders, errorMessage } from '@/api/client';
import { useToast } from '@/providers/toast';
import { fonts, useTheme } from '@/theme';
import { parseMarkdown } from '@/utils/chat-text';
import { DownloadIcon, FileIcon } from './icons';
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
        backgroundColor: colors.surfaceMuted,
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
            experimental_backgroundImage: `linear-gradient(to bottom, ${colors.surfaceMuted}00, ${colors.surfaceMuted} 90%)`,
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

const PAGE_TONES: Record<FilePageTone, { light: string; dark: string }> = {
  red: { light: 'rgba(229,72,77,0.85)', dark: 'rgba(255,105,97,0.85)' },
  blue: { light: 'rgba(59,130,246,0.85)', dark: 'rgba(110,168,255,0.85)' },
  green: { light: 'rgba(47,158,91,0.85)', dark: 'rgba(95,208,138,0.85)' },
  orange: { light: 'rgba(232,119,46,0.85)', dark: 'rgba(255,159,90,0.85)' },
  neutral: { light: 'rgba(0,0,0,0.32)', dark: 'rgba(255,255,255,0.4)' },
};

function ArchiveFolder() {
  return (
    <View style={{ ...ARCHIVE_ART.slot, alignItems: 'center', justifyContent: 'center' }}>
      <Svg
        width={ARCHIVE_ART.width}
        height={ARCHIVE_ART.height}
        viewBox={ARCHIVE_ART.viewBox}
      >
        <Defs>
          {Object.entries(ARCHIVE_ART.gradients).map(([name, { from, to }]) => (
            <LinearGradient key={name} id={name} x1="0" y1="0" x2="1" y2="1">
              <Stop offset="0" stopColor={from} />
              <Stop offset="1" stopColor={to} />
            </LinearGradient>
          ))}
        </Defs>
        {ARCHIVE_ART.shapes.map(({ d, fill }) => (
          <Path key={d} d={d} fill={fill in ARCHIVE_ART.gradients ? `url(#${fill})` : fill} />
        ))}
      </Svg>
    </View>
  );
}

/** A file Eevee sent: a markdown file shows its first lines, any other file is a compact row. Downloads with auth headers and opens QuickLook / Share sheet. */
export function ChatFile({ file }: { file: ChatFileAttachment }) {
  const { colors, scheme } = useTheme();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [pressed, setPressed] = useState(false);
  const markdown = useMarkdownText(file);

  const { title: displayTitle, meta: metaText, page, archive } = describeChatFile(file);
  const line = scheme === 'dark' ? 'rgba(255,255,255,0.16)' : 'rgba(0,0,0,0.13)';

  const openFile = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const url =
        file.url && /^https?:\/\//i.test(file.url)
          ? file.url
          : file.url && file.url.startsWith('/v1/')
            ? `${API_URL}${file.url}`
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

  // The touch area must take the chat's width, or long text stretches the card off screen.
  const touchArea = { width: '100%', maxWidth: CHAT_CARD_PHONE_MAX_WIDTH } as const;
  const surface = {
    borderRadius: MESSAGE_BUBBLE.borderRadius,
    borderCurve: 'continuous',
    borderWidth: 1,
    borderColor: colors.cardBorder,
    // The iPhone's stand-in for the web's hover fill. The page stays white on top of it.
    backgroundColor: pressed ? (scheme === 'dark' ? '#2c2c31' : colors.bg) : colors.cardBg,
    overflow: 'hidden',
  } as const;

  if (!markdown.failed) {
    const { title, body } = markdownPreview(markdown.text ?? '', file.title);
    return (
      <PressableScale
        disabled={busy}
        onPress={() => void openFile()}
        onPressIn={() => setPressed(true)}
        onPressOut={() => setPressed(false)}
        accessibilityRole="button"
        accessibilityLabel={`Download ${file.title}`}
        containerStyle={touchArea}
        style={{ ...surface, padding: MARKDOWN_CARD.inset, gap: 8 }}
      >
        <View style={{ minHeight: 36, flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 8 }}>
          <Txt size={17} weight="medium" color="ink" numberOfLines={1} style={{ flex: 1 }}>
            {title}
          </Txt>
          {busy ? <ActivityIndicator size="small" color={colors.muted} /> : null}
        </View>
        {markdown.text === null || body ? <MarkdownPreview body={body} loading={markdown.text === null} /> : null}
      </PressableScale>
    );
  }

  return (
    <PressableScale
      disabled={busy}
      onPress={() => void openFile()}
      onPressIn={() => setPressed(true)}
      onPressOut={() => setPressed(false)}
      accessibilityRole="button"
      accessibilityLabel={`Download ${file.title}`}
      containerStyle={touchArea}
      style={{
        ...surface,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 16,
        paddingLeft: 14,
        paddingRight: 20,
        paddingVertical: 11,
      }}
    >
      {page ? (
        <View
          style={{
            width: 48,
            height: 54,
            marginTop: 2,
            marginBottom: -14,
            borderTopLeftRadius: 8,
            borderTopRightRadius: 8,
            borderCurve: 'continuous',
            borderWidth: 1,
            borderBottomWidth: 0,
            borderColor: colors.cardBorder,
            backgroundColor: scheme === 'dark' ? '#2a2a2e' : '#ffffff',
            paddingHorizontal: 7,
            paddingTop: 9,
            gap: 5,
          }}
        >
          <View style={{ height: 2.5, width: '48%', borderRadius: 1.5, backgroundColor: PAGE_TONES[page][scheme] }} />
          <View style={{ height: 2, width: '100%', borderRadius: 1, backgroundColor: line }} />
          <View style={{ height: 2, width: '78%', borderRadius: 1, backgroundColor: line }} />
        </View>
      ) : archive ? (
        <ArchiveFolder />
      ) : (
        <View
          style={{
            width: 36,
            height: 36,
            // Fills the same 48x42 slot as a page, so names line up across rows.
            marginHorizontal: 6,
            marginVertical: 3,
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

      <View style={{ flex: 1, minWidth: 0, gap: 2, transform: [{ translateY: 1 }] }}>
        <Txt size={14} weight="medium" color="ink" numberOfLines={1} ellipsizeMode="middle">
          {displayTitle}
        </Txt>
        <Txt size={12} color="muted" numberOfLines={1}>
          {metaText}
        </Txt>
      </View>

      {archive ? (
        // Part of the row, which is the button: it fills while the row is pressed, as on hover on the web.
        <View
          style={{
            width: 32,
            height: 32,
            marginRight: -8,
            borderRadius: 16,
            alignItems: 'center',
            justifyContent: 'center',
            backgroundColor: pressed ? colors.btnBg : 'transparent',
          }}
        >
          {busy ? (
            <ActivityIndicator size="small" color={colors.muted} />
          ) : (
            <DownloadIcon size={18} color={pressed ? colors.ink : colors.muted} />
          )}
        </View>
      ) : busy ? (
        <ActivityIndicator size="small" color={colors.muted} />
      ) : null}
    </PressableScale>
  );
}
