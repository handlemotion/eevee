import { Image } from 'expo-image';
import { useState } from 'react';
import { Modal, Pressable, ScrollView, useWindowDimensions, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { ChatImageAttachment } from '@/api/types';
import { useArtifactImage } from '@/hooks/use-artifact-image';
import { useTheme } from '@/theme';
import { HeaderButton } from './header';
import { CrossIcon } from './icons';

const MAX_WIDTH = 300;
const MAX_HEIGHT = 260;

/** A picture Eevee sent, e.g. a screenshot from a task. Opens full screen, where it can be zoomed. */
export function ChatImage({ image }: { image: ChatImageAttachment }) {
  const { colors } = useTheme();
  const url = image.url && /^(https:|data:image\/)/i.test(image.url) ? image.url : null;
  const artifact = useArtifactImage(url ? undefined : image.taskId, image.artifactId);
  const [ratio, setRatio] = useState(16 / 10);
  const [open, setOpen] = useState(false);
  const src = url ?? artifact.src;

  if (!src && artifact.failed) return null;
  const width = Math.min(MAX_WIDTH, MAX_HEIGHT * ratio);
  return (
    <>
      <Pressable
        disabled={!src}
        onPress={() => setOpen(true)}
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
          <Image source={src} contentFit="cover" style={{ flex: 1 }} onLoad={(e) => setRatio(e.source.width / e.source.height)} />
        ) : null}
      </Pressable>
      {src ? <Viewer src={src} title={image.title} visible={open} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

function Viewer({ src, title, visible, onClose }: { src: string; title: string; visible: boolean; onClose: () => void }) {
  const { width, height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <View style={{ flex: 1, backgroundColor: '#000' }}>
        <ScrollView
          maximumZoomScale={4}
          centerContent
          contentInsetAdjustmentBehavior="never"
          showsHorizontalScrollIndicator={false}
          showsVerticalScrollIndicator={false}
        >
          <Image source={src} accessibilityLabel={title || 'Image'} contentFit="contain" style={{ width, height }} />
        </ScrollView>
        <View style={{ position: 'absolute', top: insets.top + 8, left: 14 }}>
          <HeaderButton label="Close" background="#424245" onPress={onClose}>
            <CrossIcon size={26} color="#fff" />
          </HeaderButton>
        </View>
      </View>
    </Modal>
  );
}
