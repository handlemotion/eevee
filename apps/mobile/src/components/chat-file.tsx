import { formatFileSize, type ChatFileAttachment } from '@eevee/shared';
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

/** A compact PDF/file attachment card sent by Eevee. Downloads with auth headers and opens QuickLook / Share sheet. */
export function ChatFile({ file }: { file: ChatFileAttachment }) {
  const { colors, scheme } = useTheme();
  const toast = useToast();
  const [busy, setBusy] = useState(false);

  const isPdf = file.mimeType === 'application/pdf' || file.title.toLowerCase().endsWith('.pdf');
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

  return (
    <PressableScale
      disabled={busy}
      onPress={() => void openFile()}
      accessibilityRole="button"
      accessibilityLabel={`Open ${file.title}`}
      style={{
        width: '82%',
        maxWidth: 380,
        borderRadius: 16,
        borderCurve: 'continuous',
        borderWidth: 1,
        borderColor: colors.cardBorder,
        backgroundColor: colors.bg,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 12,
        paddingHorizontal: 14,
        paddingVertical: 11,
      }}
    >
      <View
        style={{
          width: 36,
          height: 36,
          borderRadius: 10,
          borderCurve: 'continuous',
          alignItems: 'center',
          justifyContent: 'center',
          backgroundColor: isPdf ? 'rgba(255, 59, 48, 0.12)' : colors.btnBg,
        }}
      >
        {isPdf ? (
          <Txt size={11} weight="semibold" style={{ color: scheme === 'dark' ? '#ff6961' : '#d70015' }}>
            PDF
          </Txt>
        ) : (
          <FileIcon size={18} color={colors.muted} />
        )}
      </View>

      <View style={{ flex: 1, gap: 2 }}>
        <Txt size={14} weight="medium" color="ink" numberOfLines={1}>
          {file.title}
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
