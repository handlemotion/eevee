import { CHAT_CARD_PHONE_MAX_WIDTH, describeChatFile, MESSAGE_BUBBLE, type ChatFileAttachment, type FilePageTone } from '@eevee/shared';
import { File, Paths } from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import { useState } from 'react';
import { ActivityIndicator, View } from 'react-native';
import { API_URL, authHeaders, errorMessage } from '@/api/client';
import { useToast } from '@/providers/toast';
import { useTheme } from '@/theme';
import { ArrowDownIcon, FileIcon } from './icons';
import { Txt } from './kit';
import { PressableScale } from './pressable-scale';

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

/** A compact PDF/file attachment card sent by Eevee. Downloads with auth headers and opens QuickLook / Share sheet. */
export function ChatFile({ file }: { file: ChatFileAttachment }) {
  const { colors, scheme } = useTheme();
  const toast = useToast();
  const [busy, setBusy] = useState(false);

  const { title: displayTitle, meta: metaText, page } = describeChatFile(file);
  const line = scheme === 'dark' ? 'rgba(255,255,255,0.16)' : 'rgba(0,0,0,0.13)';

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

  return (
    <PressableScale
      disabled={busy}
      onPress={() => void openFile()}
      accessibilityRole="button"
      accessibilityLabel={`Open ${file.title}`}
      // The touch area must take the chat's width, or a long file name stretches the card off screen.
      containerStyle={{ width: '100%', maxWidth: CHAT_CARD_PHONE_MAX_WIDTH }}
      style={{
        borderRadius: MESSAGE_BUBBLE.borderRadius,
        borderCurve: 'continuous',
        borderWidth: 1,
        borderColor: colors.cardBorder,
        backgroundColor: colors.bg,
        overflow: 'hidden',
        flexDirection: 'row',
        alignItems: 'center',
        gap: 12,
        paddingHorizontal: 14,
        paddingVertical: 11,
      }}
    >
      {page ? (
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
          <View style={{ height: 2.5, width: '48%', borderRadius: 1.5, backgroundColor: PAGE_TONES[page][scheme] }} />
          <View style={{ height: 2, width: '100%', borderRadius: 1, backgroundColor: line }} />
          <View style={{ height: 2, width: '78%', borderRadius: 1, backgroundColor: line }} />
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

      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Txt size={14} weight="medium" color="ink" numberOfLines={1}>
          {displayTitle}
        </Txt>
        <Txt size={12} color="muted" numberOfLines={1}>
          {metaText}
        </Txt>
      </View>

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
    </PressableScale>
  );
}
