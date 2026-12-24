import { CHAT_CARD_PHONE_MAX_WIDTH, CHAT_IMAGE_MAX_HEIGHT, MESSAGE_BUBBLE } from '@eevee/shared';
import { Image } from 'expo-image';
import { Children, useRef, useState, type ComponentRef, type ReactNode } from 'react';
import { Pressable, View } from 'react-native';
import type { ChatImageAttachment } from '@/api/types';
import { useStoredImage } from '@/hooks/use-artifact-image';
import { useTheme } from '@/theme';
import { ImageViewer, type Rect } from './image-viewer';

/** Taller images are cut at the bottom. */
const MIN_RATIO = CHAT_CARD_PHONE_MAX_WIDTH / CHAT_IMAGE_MAX_HEIGHT;

/** Images in one message, as wide as the chat's cards. `columns` puts several side by side in that width. */
export function ChatImages({ columns = false, children }: { columns?: boolean; children: ReactNode }) {
  const items = Children.toArray(children);
  const width = columns && items.length > 1 ? '48.8%' : '100%';
  return (
    <View
      style={{
        width: '100%',
        maxWidth: CHAT_CARD_PHONE_MAX_WIDTH,
        flexDirection: 'row',
        flexWrap: 'wrap',
        alignItems: 'flex-start',
        justifyContent: 'space-between',
        rowGap: 8,
      }}
    >
      {items.map((item, i) => (
        <View key={i} style={{ width }}>
          {item}
        </View>
      ))}
    </View>
  );
}

/** A picture in the chat's card shape. It fills the width it is given. */
export function ChatImageFrame({
  src,
  label,
  onPress,
  onSize,
}: {
  src: string | null;
  label: string;
  onPress: () => void;
  onSize?: (size: { width: number; height: number }) => void;
}) {
  const { colors } = useTheme();
  const [ratio, setRatio] = useState(16 / 10);
  return (
    <Pressable
      disabled={!src}
      onPress={onPress}
      accessibilityRole="imagebutton"
      accessibilityLabel={label}
      style={{
        width: '100%',
        aspectRatio: Math.max(ratio, MIN_RATIO),
        overflow: 'hidden',
        borderRadius: MESSAGE_BUBBLE.borderRadius,
        borderCurve: 'continuous',
        borderWidth: 1,
        borderColor: colors.cardBorder,
        backgroundColor: colors.eeveeBubble,
      }}
    >
      {src ? (
        <Image
          source={src}
          contentFit="cover"
          contentPosition="top"
          style={{ flex: 1 }}
          onLoad={({ source }) => {
            if (!source.width || !source.height) return;
            setRatio(source.width / source.height);
            onSize?.({ width: source.width, height: source.height });
          }}
        />
      ) : null}
    </Pressable>
  );
}

/** A picture stored on the server: one Eevee sent, or one the person sent from another device. Morphs open into Dorks's full-screen ImageViewer. */
export function ChatImage({ image }: { image: ChatImageAttachment }) {
  const url = image.url && /^(https:|data:image\/)/i.test(image.url) ? image.url : null;
  const artifact = useStoredImage(
    url
      ? null
      : image.attachmentId
        ? `/v1/chat/attachments/${encodeURIComponent(image.attachmentId)}`
        : image.taskId && image.artifactId
          ? `/v1/tasks/${encodeURIComponent(image.taskId)}/artifacts/${encodeURIComponent(image.artifactId)}`
          : null,
  );
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const [open, setOpen] = useState(false);
  const [origin, setOrigin] = useState<Rect | undefined>(undefined);
  const [hidden, setHidden] = useState(false);
  const thumbRef = useRef<ComponentRef<typeof View>>(null);
  const src = url ?? artifact.src;

  if (!src && artifact.failed) return null;

  const openViewer = () => {
    if (!src) return;
    thumbRef.current?.measureInWindow((x, y, w, h) => {
      setOrigin(w > 0 && h > 0 ? { x, y, width: w, height: h } : undefined);
      setOpen(true);
    });
  };

  return (
    <>
      <View ref={thumbRef} collapsable={false} style={{ opacity: hidden ? 0 : 1 }}>
        <ChatImageFrame src={src} label={image.title || 'Image'} onPress={openViewer} onSize={setSize} />
      </View>
      {src && open ? (
        <ImageViewer
          images={[{ source: { uri: src }, alt: image.title || 'Image', ...(size ? size : {}) }]}
          index={0}
          origin={origin}
          preview={{ uri: src }}
          onShown={() => setHidden(true)}
          onClosed={() => {
            setHidden(false);
            setOpen(false);
          }}
        />
      ) : null}
    </>
  );
}
