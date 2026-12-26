import { COMPOSER_MAX_HEIGHT, COMPOSER_PLACEHOLDER, MESSAGE_TEXT, type ReplyTo } from '@eevee/shared';
import { Host } from '@expo/ui';
import { Button as MenuButton, Image as SymbolImage } from '@expo/ui/swift-ui';
import { accessibilityLabel, buttonStyle, contentShape, frame, shapes } from '@expo/ui/swift-ui/modifiers';
import * as Haptics from 'expo-haptics';
import { Image } from 'expo-image';
import { useCallback, useRef, useState, type ComponentRef, type Ref } from 'react';
import { Pressable, TextInput, useWindowDimensions, View } from 'react-native';
import { errorMessage } from '@/api/client';
import type { ChatAttachment } from '@/api/types';
import { ArrowUpIcon, CallIcon, CrossIcon } from '@/components/icons';
import { ImageViewer } from '@/components/image-viewer';
import { PressableScale } from '@/components/pressable-scale';
import { ReplyQuote } from '@/components/reply-quote';
import { useToast } from '@/providers/toast';
import { fonts, useTheme } from '@/theme';
import { closePhotoTray, hasNativePhotoTray, openPhotoTray, pickChatImages } from '@/utils/pick-images';

const MAX_ATTACHMENTS = 6;
const MIN_INPUT_HEIGHT = 44;

interface Props {
  /** The message being answered, quoted above the text until it is sent or removed. */
  replyTo?: ReplyTo | null;
  onCancelReply?: () => void;
  placeholder?: string;
  autoFocus?: boolean;
  inputRef: Ref<ComponentRef<typeof TextInput>>;
  onSend: (text: string, attachments: ChatAttachment[]) => void;
  onCall?: () => void;
}

export function Composer({
  replyTo = null,
  onCancelReply,
  placeholder = COMPOSER_PLACEHOLDER,
  autoFocus = false,
  inputRef,
  onSend,
  onCall,
}: Props) {
  const { colors, scheme } = useTheme();
  const { height: windowHeight } = useWindowDimensions();
  const toast = useToast();
  const [text, setText] = useState('');
  const [inputHeight, setInputHeight] = useState(MIN_INPUT_HEIGHT);
  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);
  const [viewerIndex, setViewerIndex] = useState<number | null>(null);
  const textRef = useRef('');
  const localInputRef = useRef<ComponentRef<typeof TextInput> | null>(null);
  const maxHeight = Math.min(
    COMPOSER_MAX_HEIGHT.phone,
    Math.max(150, Math.round(windowHeight * COMPOSER_MAX_HEIGHT.phoneViewportFraction)),
  );
  const hasPayload = text.trim() !== '' || attachments.length > 0;

  const setInputRef = useCallback(
    (node: ComponentRef<typeof TextInput> | null) => {
      localInputRef.current = node;
      if (typeof inputRef === 'function') inputRef(node);
      else if (inputRef && 'current' in inputRef) {
        (inputRef as { current: ComponentRef<typeof TextInput> | null }).current = node;
      }
    },
    [inputRef],
  );

  const handleChangeText = (next: string) => {
    textRef.current = next;
    setText(next);
    if (next === '') setInputHeight(MIN_INPUT_HEIGHT);
  };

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

  const openAttach = async () => {
    if (!hasNativePhotoTray) {
      await attach('library');
      return;
    }
    try {
      await openPhotoTray({
        limit: MAX_ATTACHMENTS,
        selected: attachments.map((a) => a.id),
        camera: () => void attach('camera'),
        pick: () => {},
        remove: (assetId) => setAttachments((prev) => prev.filter((x) => x.id !== assetId)),
        load: (_assetId, attachment, err) => {
          if (err || !attachment) {
            if (err) toast.error('Could not add that image', err);
            return;
          }
          setAttachments((prev) => [...prev.filter((x) => x.id !== attachment.id), attachment].slice(0, MAX_ATTACHMENTS));
        },
      });
    } catch (err) {
      toast.error('Could not open photo picker', errorMessage(err));
    }
  };

  const submit = () => {
    if (!hasPayload) return;
    closePhotoTray();
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    onSend(text, attachments);
    textRef.current = '';
    setText('');
    setAttachments([]);
    setInputHeight(MIN_INPUT_HEIGHT);
    // Clear UIKit's text storage and scroll offset directly so a grown UITextView always snaps back to one line.
    localInputRef.current?.clear();
  };

  return (
    <View style={{ flexDirection: 'row', alignItems: 'flex-end', gap: 8 }}>
      <View
        style={{
          width: 44,
          height: 44,
          borderRadius: 22,
          backgroundColor: colors.composerBg,
          alignItems: 'center',
          justifyContent: 'center',
          overflow: 'hidden',
        }}
      >
        <Host matchContents colorScheme={scheme}>
          <MenuButton onPress={() => void openAttach()} modifiers={[buttonStyle('plain'), accessibilityLabel('Attach image')]}>
            <SymbolImage
              systemName="plus"
              size={19}
              color={colors.ink}
              modifiers={[frame({ width: 44, height: 44 }), contentShape(shapes.rectangle())]}
            />
          </MenuButton>
        </Host>
      </View>

      <View
        style={{
          flex: 1,
          minHeight: 44,
          justifyContent: 'center',
          borderRadius: 22,
          borderCurve: 'continuous',
          backgroundColor: colors.composerBg,
        }}
      >
        {replyTo ? (
          <View
            style={{
              flexDirection: 'row',
              alignItems: 'flex-start',
              marginHorizontal: 6,
              marginTop: 6,
              borderRadius: 16,
              borderCurve: 'continuous',
              backgroundColor: colors.inputBg,
            }}
          >
            <ReplyQuote replyTo={replyTo} color={colors.text} style={{ flex: 1, paddingLeft: 12, paddingVertical: 8 }} />
            <Pressable
              onPress={onCancelReply}
              accessibilityRole="button"
              accessibilityLabel="Cancel reply"
              hitSlop={4}
              style={{ width: 36, height: 36, alignItems: 'center', justifyContent: 'center' }}
            >
              <CrossIcon size={18} color={colors.muted} />
            </Pressable>
          </View>
        ) : null}
        {attachments.length > 0 ? (
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, paddingHorizontal: 12, paddingTop: 10, paddingBottom: 2 }}>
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
        <TextInput
          ref={setInputRef}
          autoFocus={autoFocus}
          multiline
          scrollEnabled={inputHeight >= maxHeight}
          value={text}
          onChangeText={handleChangeText}
          onContentSizeChange={(e) => {
            if (textRef.current === '') {
              setInputHeight(MIN_INPUT_HEIGHT);
              return;
            }
            const next = Math.ceil(e.nativeEvent.contentSize.height);
            setInputHeight(Math.min(maxHeight, Math.max(MIN_INPUT_HEIGHT, next)));
          }}
          placeholder={placeholder}
          accessibilityLabel={placeholder}
          placeholderTextColor={colors.muted}
          selectionColor={colors.link}
          style={{
            height: inputHeight,
            minHeight: MIN_INPUT_HEIGHT,
            maxHeight,
            paddingHorizontal: 16,
            paddingTop: 11,
            paddingBottom: 11,
            fontFamily: fonts.regular,
            ...MESSAGE_TEXT.phone,
            color: colors.ink,
          }}
        />
      </View>

      {!hasPayload && onCall ? (
        <PressableScale
          onPress={onCall}
          hitSlop={6}
          accessibilityLabel="Call Eevee"
          style={{
            width: 44,
            height: 44,
            alignItems: 'center',
            justifyContent: 'center',
            borderRadius: 22,
            backgroundColor: colors.composerBg,
          }}
        >
          <CallIcon size={20} color={colors.text} />
        </PressableScale>
      ) : (
        <PressableScale
          onPress={submit}
          disabled={!hasPayload}
          hitSlop={6}
          accessibilityLabel="Send"
          style={{
            width: 44,
            height: 44,
            alignItems: 'center',
            justifyContent: 'center',
            borderRadius: 22,
            backgroundColor: hasPayload ? colors.sendBg : colors.sendDisabledBg,
          }}
        >
          <ArrowUpIcon size={20} color={hasPayload ? colors.sendFg : colors.sendDisabledFg} />
        </PressableScale>
      )}
    </View>
  );
}
