import { Image } from 'expo-image';
import { useRef, useState, type ComponentRef } from 'react';
import { Pressable, View } from 'react-native';
import type { ChatImageAttachment } from '@/api/types';
import { useArtifactImage } from '@/hooks/use-artifact-image';
import { useTheme } from '@/theme';
import { ImageViewer, type Rect } from './image-viewer';

const MAX_WIDTH = 300;
const MAX_HEIGHT = 260;

/** A picture Eevee sent, e.g. a screenshot from a task. Morphs open into Dorks's full-screen ImageViewer. */
export function ChatImage({ image }: { image: ChatImageAttachment }) {
  const { colors } = useTheme();
  const url = image.url && /^(https:|data:image\/)/i.test(image.url) ? image.url : null;
  const artifact = useArtifactImage(url ? undefined : image.taskId, image.artifactId);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const [open, setOpen] = useState(false);
  const [origin, setOrigin] = useState<Rect | undefined>(undefined);
  const [hidden, setHidden] = useState(false);
  const thumbRef = useRef<ComponentRef<typeof View>>(null);
  const src = url ?? artifact.src;

  if (!src && artifact.failed) return null;
  const ratio = size ? size.width / size.height : 16 / 10;
  const width = Math.min(MAX_WIDTH, MAX_HEIGHT * ratio);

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
        <Pressable
          disabled={!src}
          onPress={openViewer}
          accessibilityRole="imagebutton"
          accessibilityLabel={image.title || 'Image'}
          style={{
            width,
            height: width / ratio,
            overflow: 'hidden',
            borderRadius: 16,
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
              style={{ flex: 1 }}
              onLoad={(e) => setSize({ width: e.source.width, height: e.source.height })}
            />
          ) : null}
        </Pressable>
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
