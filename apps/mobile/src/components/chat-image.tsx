import { albumLayout, CHAT_CARD_PHONE_MAX_WIDTH, CHAT_IMAGE_MAX_HEIGHT, IMAGE_ALBUM, MESSAGE_BUBBLE } from '@eevee/shared';
import { Image, type ImageSource } from 'expo-image';
import { useRef, useState, type ComponentRef } from 'react';
import { Pressable, View } from 'react-native';
import { API_URL, authHeaders } from '@/api/client';
import type { ChatImageAttachment } from '@/api/types';
import { useStoredImage, useStoredImages } from '@/hooks/use-artifact-image';
import { useTheme } from '@/theme';
import { ImageViewer, type Rect } from './image-viewer';
import { Txt } from './kit';

type DirectImageSource = ImageSource & { uri: string };

/** Taller images are cut at the bottom. */
const MIN_RATIO = CHAT_CARD_PHONE_MAX_WIDTH / CHAT_IMAGE_MAX_HEIGHT;

/** A picture in the chat's card shape. It fills the width it is given. */
function ChatImageFrame({
  source,
  label,
  onPress,
  onSize,
  onError,
}: {
  source: DirectImageSource | null;
  label: string;
  onPress: () => void;
  onSize?: (size: { width: number; height: number }) => void;
  onError?: () => void;
}) {
  const { colors } = useTheme();
  const [ratio, setRatio] = useState(16 / 10);
  return (
    <Pressable
      disabled={!source}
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
        backgroundColor: colors.surfaceMuted,
      }}
    >
      {source ? (
        <Image
          source={source}
          contentFit="cover"
          contentPosition="top"
          style={{ flex: 1 }}
          onLoad={({ source: loaded }) => {
            if (!loaded.width || !loaded.height) return;
            setRatio(loaded.width / loaded.height);
            onSize?.({ width: loaded.width, height: loaded.height });
          }}
          onError={onError}
        />
      ) : null}
    </Pressable>
  );
}

/** Direct source for URLs, inline data URIs, and bucket-backed chat attachments streamed with bearer auth. */
function directSource(image: ChatImageAttachment): DirectImageSource | null {
  if (image.url && /^(https:|data:image\/)/i.test(image.url)) {
    return { uri: image.url };
  }
  if (image.attachmentId) {
    return {
      uri: `${API_URL}/v1/chat/attachments/${encodeURIComponent(image.attachmentId)}/raw`,
      headers: authHeaders(),
    };
  }
  return null;
}

/** The API path of a task artifact image that is fetched through the JSON endpoint. */
function storedImageKey(image: ChatImageAttachment): string | null {
  if (directSource(image)) return null;
  if (image.taskId && image.artifactId) {
    return `/v1/tasks/${encodeURIComponent(image.taskId)}/artifacts/${encodeURIComponent(image.artifactId)}`;
  }
  return null;
}

/** A picture stored on the server: one Eevee sent, or one the person sent from any device. Morphs open into Dorks's full-screen ImageViewer. */
function ChatImage({ image }: { image: ChatImageAttachment }) {
  const direct = directSource(image);
  const artifact = useStoredImage(storedImageKey(image));
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const [open, setOpen] = useState(false);
  const [origin, setOrigin] = useState<Rect | undefined>(undefined);
  const [hidden, setHidden] = useState(false);
  const [failed, setFailed] = useState(false);
  const thumbRef = useRef<ComponentRef<typeof View>>(null);
  const source: DirectImageSource | null = direct ?? (artifact.src ? { uri: artifact.src } : null);

  if (failed || (!source && artifact.failed)) return null;

  const openViewer = () => {
    if (!source) return;
    thumbRef.current?.measureInWindow((x, y, w, h) => {
      setOrigin(w > 0 && h > 0 ? { x, y, width: w, height: h } : undefined);
      setOpen(true);
    });
  };

  return (
    <>
      <View ref={thumbRef} collapsable={false} style={{ opacity: hidden ? 0 : 1 }}>
        <ChatImageFrame
          source={source}
          label={image.title || 'Image'}
          onPress={openViewer}
          onSize={setSize}
          onError={() => setFailed(true)}
        />
      </View>
      {source && open ? (
        <ImageViewer
          images={[{ source, alt: image.title || 'Image', ...(size ? size : {}) }]}
          index={0}
          origin={origin}
          preview={source}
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
  const [failedIds, setFailedIds] = useState<Record<string, true>>({});
  const [viewer, setViewer] = useState<{ id: string; origin?: Rect } | null>(null);
  const [hiddenId, setHiddenId] = useState<string | null>(null);
  const tileRefs = useRef<Record<string, ComponentRef<typeof View> | null>>({});

  const items = images.flatMap((image) => {
    if (failedIds[image.id]) return [];
    const direct = directSource(image);
    if (direct) return [{ image, source: direct }];
    const key = storedImageKey(image);
    const src = key ? stored[key] : false;
    return src === false ? [] : [{ image, source: src ? ({ uri: src } as DirectImageSource) : null }];
  });
  if (items.length === 0) return null;
  if (items.length === 1) {
    return (
      <View style={{ width: '100%', maxWidth: CHAT_CARD_PHONE_MAX_WIDTH }}>
        <ChatImage image={items[0]!.image} />
      </View>
    );
  }

  const { tiles, hidden, columns, width: albumWidth } = albumLayout(items.length);
  const shown = items.slice(0, tiles);
  const rows = [shown.slice(0, columns), shown.slice(columns)].filter((row) => row.length > 0);
  const ready = items.flatMap(({ image, source }) => (source ? [{ image, source }] : []));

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
          width: albumWidth,
          maxWidth: '100%',
          gap: IMAGE_ALBUM.gap,
        }}
      >
        {rows.map((row) => (
          <View key={row[0]!.image.id} style={{ flexDirection: 'row', gap: IMAGE_ALBUM.gap }}>
            {row.map(({ image, source }) => {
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
                    aspectRatio: 1,
                    overflow: 'hidden',
                    borderRadius: MESSAGE_BUBBLE.borderRadius,
                    borderCurve: 'continuous',
                    borderWidth: 1,
                    borderColor: colors.cardBorder,
                    backgroundColor: colors.surfaceMuted,
                    opacity: hiddenId === image.id ? 0 : 1,
                  }}
                >
                  <Pressable
                    disabled={!source}
                    onPress={() => openViewer(image.id)}
                    accessibilityRole="imagebutton"
                    accessibilityLabel={`${image.title || 'Image'}${more ? ` and ${more} more` : ''}`}
                    style={{ flex: 1 }}
                  >
                    {source ? (
                      <Image
                        source={source}
                        contentFit="cover"
                        contentPosition="top"
                        style={{ flex: 1 }}
                        onLoad={({ source: loaded }) => {
                          if (!loaded.width || !loaded.height) return;
                          const size = { width: loaded.width, height: loaded.height };
                          setSizes((prev) => ({ ...prev, [image.id]: size }));
                        }}
                        onError={() => setFailedIds((prev) => (prev[image.id] ? prev : { ...prev, [image.id]: true }))}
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
          images={ready.map(({ image, source }) => ({ source, alt: image.title || 'Image', ...sizes[image.id] }))}
          index={ready.indexOf(opened)}
          origin={viewer.origin}
          preview={opened.source}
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
