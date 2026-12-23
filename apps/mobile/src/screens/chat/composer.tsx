import { MESSAGE_TEXT, type ReplyTo } from '@eevee/shared';
import { Host } from '@expo/ui';
import { Button as MenuButton, Image as SymbolImage, Menu } from '@expo/ui/swift-ui';
import { accessibilityLabel, contentShape, frame, shapes } from '@expo/ui/swift-ui/modifiers';
import * as Haptics from 'expo-haptics';
import { Image } from 'expo-image';
import { useState, type ComponentRef, type Ref } from 'react';
import { Pressable, TextInput, View } from 'react-native';
import { errorMessage } from '@/api/client';
import type { ChatAttachment } from '@/api/types';
import { ArrowUpIcon, CrossIcon } from '@/components/icons';
import { ImageViewer } from '@/components/image-viewer';
import { PressableScale } from '@/components/pressable-scale';
import { ReplyQuote } from '@/components/reply-quote';
import { useToast } from '@/providers/toast';
import { fonts, useTheme } from '@/theme';
import { pickChatImages } from '@/utils/pick-images';

const MAX_ATTACHMENTS = 6;

interface Props {
  streaming: boolean;
  /** The message being answered, quoted above the text until it is sent or removed. */
  replyTo?: ReplyTo | null;
  onCancelReply?: () => void;
  placeholder?: string;
  inputRef: Ref<ComponentRef<typeof TextInput>>;
  onSend: (text: string, attachments: ChatAttachment[]) => void;
  onStop: () => void;
}

export function Composer({ streaming, replyTo = null, onCancelReply, placeholder = 'Ask Eevee', inputRef, onSend, onStop }: Props) {
  const { colors, scheme } = useTheme();
  const toast = useToast();
  const [text, setText] = useState('');
  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);
  const [viewerIndex, setViewerIndex] = useState<number | null>(null);
  const hasPayload = text.trim() !== '' || attachments.length > 0;
  const stops = streaming && !hasPayload;
  const active = hasPayload || streaming;

  const attach = async (source: 'library' | 'camera') => {
    const left = MAX_ATTACHMENTS - attachments.length;
    if (left <= 0) {
      toast.error(`You can send up to ${MAX_ATTACHMENTS} images at a time`);
      return;
    }
    try {
      const picked = await pickChatImages(source, left);
      setAttachments((prev) => [...prev, ...picked].slice(0, MAX_ATTACHMENTS));
    } catch (err) {
      toast.error('Could not add that image', errorMessage(err));
    }
  };

  const submit = () => {
    if (stops) {
      onStop();
      return;
    }
    if (!hasPayload) return;
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    onSend(text, attachments);
    setText('');
    setAttachments([]);
  };

  return (
    <View
      style={{
        gap: 6,
        padding: 7,
        borderRadius: 25,
        borderCurve: 'continuous',
        borderWidth: 1,
        borderColor: colors.composerBorder,
        backgroundColor: colors.bg,
      }}
    >
      {replyTo ? (
        <View style={{ flexDirection: 'row', alignItems: 'flex-start', borderRadius: 18, borderCurve: 'continuous', backgroundColor: colors.inputBg }}>
          <ReplyQuote replyTo={replyTo} color={colors.text} style={{ flex: 1, paddingLeft: 14, paddingVertical: 9 }} />
          <Pressable
            onPress={onCancelReply}
            accessibilityRole="button"
            accessibilityLabel="Cancel reply"
            hitSlop={4}
            style={{ width: 38, height: 38, alignItems: 'center', justifyContent: 'center' }}
          >
            <CrossIcon size={18} color={colors.muted} />
          </Pressable>
        </View>
      ) : null}
      {attachments.length > 0 ? (
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, paddingHorizontal: 6, paddingTop: 6, paddingBottom: 2 }}>
          {attachments.map((a, idx) => (
            <View key={a.id}>
              <Pressable
                onPress={() => setViewerIndex(idx)}
                accessibilityRole="imagebutton"
                accessibilityLabel={`Open ${a.name}`}
              >
                <Image
                  source={`data:${a.mimeType};base64,${a.dataBase64}`}
                  accessibilityLabel={a.name}
                  contentFit="cover"
                  style={{ width: 64, height: 64, borderRadius: 14, borderCurve: 'continuous' }}
                />
              </Pressable>
              <Pressable
                onPress={() => setAttachments((prev) => prev.filter((x) => x.id !== a.id))}
                accessibilityRole="button"
                accessibilityLabel={`Remove ${a.name}`}
                hitSlop={11}
                style={{
                  position: 'absolute',
                  top: -6,
                  right: -6,
                  width: 22,
                  height: 22,
                  alignItems: 'center',
                  justifyContent: 'center',
                  borderRadius: 11,
                  borderWidth: 1,
                  borderColor: colors.cardBorder,
                  backgroundColor: colors.surfaceElevated,
                }}
              >
                <CrossIcon size={14} color={colors.text} />
              </Pressable>
            </View>
          ))}
        </View>
      ) : null}
      {viewerIndex !== null && attachments.length > 0 ? (
        <ImageViewer
          images={attachments.map((a) => ({
            source: { uri: `data:${a.mimeType};base64,${a.dataBase64}` },
            alt: a.name || 'Attached image',
          }))}
          index={Math.min(viewerIndex, attachments.length - 1)}
          onShown={() => {}}
          onClosed={() => setViewerIndex(null)}
        />
      ) : null}
      <View style={{ flexDirection: 'row', alignItems: 'flex-end' }}>
        <Host matchContents colorScheme={scheme}>
          <Menu
            label={
              <SymbolImage
                systemName="plus"
                size={18}
                color={colors.muted}
                modifiers={[frame({ width: 44, height: 40 }), contentShape(shapes.rectangle())]}
              />
            }
            modifiers={[accessibilityLabel('Attach image')]}
          >
            <MenuButton label="Photo Library" systemImage="photo.on.rectangle" onPress={() => void attach('library')} />
            <MenuButton label="Take Photo" systemImage="camera" onPress={() => void attach('camera')} />
          </Menu>
        </Host>
        <TextInput
          ref={inputRef}
          multiline
          value={text}
          onChangeText={setText}
          placeholder={placeholder}
          accessibilityLabel={placeholder}
          placeholderTextColor={colors.muted}
          selectionColor={colors.link}
          style={{
            flex: 1,
            minHeight: 40,
            maxHeight: 150,
            paddingHorizontal: 2,
            paddingTop: 9,
            paddingBottom: 9,
            fontFamily: fonts.regular,
            ...MESSAGE_TEXT.phone,
            color: colors.ink,
          }}
        />
        <PressableScale
          onPress={submit}
          disabled={!active}
          hitSlop={6}
          accessibilityLabel={stops ? 'Stop' : 'Send'}
          style={{
            width: 48,
            height: 38,
            marginLeft: 6,
            marginBottom: 1,
            alignItems: 'center',
            justifyContent: 'center',
            borderRadius: 19,
            backgroundColor: active ? colors.sendBg : colors.sendDisabledBg,
          }}
        >
          {stops ? (
            <View style={{ width: 12, height: 12, borderRadius: 3, backgroundColor: colors.sendFg }} />
          ) : (
            <ArrowUpIcon size={20} color={active ? colors.sendFg : colors.sendDisabledFg} />
          )}
        </PressableScale>
      </View>
    </View>
  );
}
