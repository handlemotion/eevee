import { albumLayout, CHAT_CARD_PHONE_MAX_WIDTH, CHAT_IMAGE_MAX_HEIGHT, IMAGE_ALBUM, MESSAGE_BUBBLE } from '@eevee/shared';
import { Image } from 'expo-image';
import { useRef, useState, type ComponentRef } from 'react';
import { Pressable, View } from 'react-native';
import type { ChatImageAttachment } from '@/api/types';
import { useStoredImage, useStoredImages } from '@/hooks/use-artifact-image';
import { useTheme } from '@/theme';
import { ImageViewer, type Rect } from './image-viewer';
import { Txt } from './kit';

/** Taller images are cut at the bottom. */
const MIN_RATIO = CHAT_CARD_PHONE_MAX_WIDTH / CHAT_IMAGE_MAX_HEIGHT;

/** A picture in the chat's card shape. It fills the width it is given. */
function ChatImageFrame({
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

function directUrl(image: ChatImageAttachment): string | null {
  return image.url && /^(https:|data:image\/)/i.test(image.url) ? image.url : null;
}

/** The API path of an image that carries no address of its own. */
function storedImageKey(image: ChatImageAttachment): string | null {
  if (directUrl(image)) return null;
  if (image.attachmentId) return `/v1/chat/attachments/${encodeURIComponent(image.attachmentId)}`;
  if (image.taskId && image.artifactId) {
    return `/v1/tasks/${encodeURIComponent(image.taskId)}/artifacts/${encodeURIComponent(image.artifactId)}`;
  }
  return null;
}

/** A picture stored on the server: one Eevee sent, or one the person sent from another device. Morphs open into Dorks's full-screen ImageViewer. */
function ChatImage({ image }: { image: ChatImageAttachment }) {
  const url = directUrl(image);
  const artifact = useStoredImage(storedImageKey(image));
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

/** The pictures in one message. One shows whole; several are a group of tiles that opens as one gallery. */
export function ChatImageAlbum({ images }: { images: ChatImageAttachment[] }) {
  const { colors } = useTheme();
  const stored = useStoredImages(images.flatMap((image) => storedImageKey(image) ?? []));
  const [sizes, setSizes] = useState<Record<string, { width: number; height: number }>>({});
  const [viewer, setViewer] = useState<{ id: string; origin?: Rect } | null>(null);
  const [hiddenId, setHiddenId] = useState<string | null>(null);
  const tileRefs = useRef<Record<string, ComponentRef<typeof View> | null>>({});

  const items = images.flatMap((image) => {
    const key = storedImageKey(image);
    const src = directUrl(image) ?? (key ? stored[key] : false);
    return src === false ? [] : [{ image, src: src ?? null }];
  });
  if (items.length === 0) return null;
  if (items.length === 1) {
    return (
      <View style={{ width: '100%', maxWidth: CHAT_CARD_PHONE_MAX_WIDTH }}>
        <ChatImage image={items[0]!.image} />
      </View>
    );
  }

  const { tiles, hidden, wideFirst } = albumLayout(items.length);
  const shown = items.slice(0, tiles);
  const rows = wideFirst ? [shown.slice(0, 1), shown.slice(1)] : [shown.slice(0, 2), shown.slice(2)];
  const ready = items.flatMap(({ image, src }) => (src ? [{ image, src }] : []));

  const openViewer = (id: string) => {
    tileRefs.current[id]?.measureInWindow((x, y, width, height) => {
      setViewer({ id, origin: width > 0 && height > 0 ? { x, y, width, height } : undefined });
    });
  };
  const opened = viewer ? ready.find(({ image }) => image.id === viewer.id) : undefined;

  return (
    <>
      <View
        style={{
          width: '100%',
          maxWidth: CHAT_CARD_PHONE_MAX_WIDTH,
          gap: IMAGE_ALBUM.gap,
          overflow: 'hidden',
          borderRadius: MESSAGE_BUBBLE.borderRadius,
          borderCurve: 'continuous',
          borderWidth: 1,
          borderColor: colors.cardBorder,
        }}
      >
        {rows
          .filter((row) => row.length > 0)
          .map((row) => (
            <View key={row[0]!.image.id} style={{ flexDirection: 'row', gap: IMAGE_ALBUM.gap }}>
              {row.map(({ image, src }) => {
                const more = image.id === shown[tiles - 1]!.image.id ? hidden : 0;
                return (
                  <View
                    key={image.id}
                    ref={(node) => {
                      tileRefs.current[image.id] = node;
                    }}
                    collapsable={false}
                    style={{
                      flex: 1,
                      aspectRatio: row.length === 1 ? IMAGE_ALBUM.wideRatio : 1,
                      backgroundColor: colors.eeveeBubble,
                      opacity: hiddenId === image.id ? 0 : 1,
                    }}
                  >
                    <Pressable
                      disabled={!src}
                      onPress={() => openViewer(image.id)}
                      accessibilityRole="imagebutton"
                      accessibilityLabel={`${image.title || 'Image'}${more ? ` and ${more} more` : ''}`}
                      style={{ flex: 1 }}
                    >
                      {src ? (
                        <Image
                          source={src}
                          contentFit="cover"
                          contentPosition="top"
                          style={{ flex: 1 }}
                          onLoad={({ source }) => {
                            if (!source.width || !source.height) return;
                            const size = { width: source.width, height: source.height };
                            setSizes((prev) => ({ ...prev, [image.id]: size }));
                          }}
                        />
                      ) : null}
                      {more ? (
                        <View
                          pointerEvents="none"
                          style={{
                            position: 'absolute',
                            top: 0,
                            right: 0,
                            bottom: 0,
                            left: 0,
                            alignItems: 'center',
                            justifyContent: 'center',
                            backgroundColor: IMAGE_ALBUM.moreOverlay,
                          }}
                        >
                          <Txt size={IMAGE_ALBUM.moreFontSize} weight="medium" style={{ color: '#ffffff' }}>
                            +{more}
                          </Txt>
                        </View>
                      ) : null}
                    </Pressable>
                  </View>
                );
              })}
            </View>
          ))}
      </View>
      {viewer && opened ? (
        <ImageViewer
          images={ready.map(({ image, src }) => ({ source: { uri: src }, alt: image.title || 'Image', ...sizes[image.id] }))}
          index={ready.indexOf(opened)}
          origin={viewer.origin}
          preview={{ uri: opened.src }}
          onShown={() => setHiddenId(viewer.id)}
          onClosed={() => {
            setHiddenId(null);
            setViewer(null);
          }}
        />
      ) : null}
    </>
  );
}
