import { CHAT_CARD_PHONE_MAX_WIDTH, linkHostOf, MESSAGE_BUBBLE, type ChatLinkAttachment } from '@eevee/shared';
import { Image } from 'expo-image';
import { useEffect, useState } from 'react';
import { View } from 'react-native';
import { useTheme } from '@/theme';
import { GlobeIcon } from './icons';
import { Txt } from './kit';
import { PressableScale } from './pressable-scale';
import { openLink } from './rich-text';

const OG_IMAGE_INSET = 6;
const OG_IMAGE_RADIUS = MESSAGE_BUBBLE.borderRadius - OG_IMAGE_INSET;

function isSafeLinkImage(src: string | undefined): src is string {
  return Boolean(src && (src.startsWith('data:image/') || /^https?:\/\//i.test(src)));
}

/**
 * Open Graph link preview attachment card adapted to Eevee's 24px continuous card surface.
 * - With an OG image: slightly inset 1.91:1 image with concentric 18px corners on a white
 *   backdrop (keeping transparent light-page artwork legible in dark mode), followed by title and domain.
 * - Without an OG image (or if the image fails to load): clean single-row card with a circular
 *   favicon/globe badge, truncated title, and site · domain subtitle.
 */
export function ChatLink({ link }: { link: ChatLinkAttachment }) {
  const { colors } = useTheme();
  const [imageFailed, setImageFailed] = useState(false);
  const [faviconStep, setFaviconStep] = useState(0);

  useEffect(() => {
    setImageFailed(false);
  }, [link.imageUrl]);

  useEffect(() => {
    setFaviconStep(0);
  }, [link.faviconUrl, link.url]);

  const domain = linkHostOf(link.url);
  const rawSite = link.siteName?.trim();
  const site = rawSite && rawSite.toLowerCase() !== domain.toLowerCase() ? rawSite : undefined;
  const subtitle = site ? `${site} · ${domain}` : domain;
  const picture = !imageFailed && isSafeLinkImage(link.imageUrl) ? link.imageUrl : undefined;

  const faviconCandidates: string[] = [];
  if (isSafeLinkImage(link.faviconUrl)) faviconCandidates.push(link.faviconUrl);
  if (domain) {
    faviconCandidates.push(`https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=64`);
  }
  const faviconSrc = faviconCandidates[faviconStep];

  if (!picture) {
    return (
      <PressableScale
        onPress={() => openLink(link.url)}
        accessibilityRole="link"
        accessibilityLabel={`Open ${link.title}`}
        style={{
          width: '100%',
          maxWidth: CHAT_CARD_PHONE_MAX_WIDTH,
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
          paddingVertical: 12,
        }}
      >
        <View
          style={{
            width: 36,
            height: 36,
            borderRadius: 18,
            backgroundColor: colors.btnBg,
            alignItems: 'center',
            justifyContent: 'center',
            overflow: 'hidden',
          }}
        >
          {faviconSrc ? (
            <Image
              source={faviconSrc}
              contentFit="contain"
              style={{ width: 20, height: 20, borderRadius: 4 }}
              onError={() => setFaviconStep((step) => step + 1)}
              accessible={false}
            />
          ) : (
            <GlobeIcon size={17} color={colors.muted} />
          )}
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Txt size={14.5} weight="medium" color="ink" numberOfLines={1} style={{ lineHeight: 20 }}>
            {link.title}
          </Txt>
          <Txt size={12.5} color="muted" numberOfLines={1} style={{ lineHeight: 17.5 }}>
            {subtitle}
          </Txt>
        </View>
      </PressableScale>
    );
  }

  return (
    <PressableScale
      onPress={() => openLink(link.url)}
      accessibilityRole="link"
      accessibilityLabel={`Open ${link.title}`}
      style={{
        width: '100%',
        maxWidth: CHAT_CARD_PHONE_MAX_WIDTH,
        borderRadius: MESSAGE_BUBBLE.borderRadius,
        borderCurve: 'continuous',
        borderWidth: 1,
        borderColor: colors.cardBorder,
        backgroundColor: colors.bg,
        overflow: 'hidden',
      }}
    >
      <View style={{ paddingTop: OG_IMAGE_INSET, paddingHorizontal: OG_IMAGE_INSET }}>
        <View
          style={{
            position: 'relative',
            width: '100%',
            aspectRatio: 1.91,
            borderRadius: OG_IMAGE_RADIUS,
            borderCurve: 'continuous',
            overflow: 'hidden',
          }}
        >
          <Image
            source={picture}
            contentFit="cover"
            style={{ width: '100%', height: '100%', backgroundColor: '#ffffff' }}
            onError={() => setImageFailed(true)}
            accessible={false}
          />
          <View
            pointerEvents="none"
            style={{
              position: 'absolute',
              top: 0,
              right: 0,
              bottom: 0,
              left: 0,
              borderRadius: OG_IMAGE_RADIUS,
              borderCurve: 'continuous',
              borderWidth: 1,
              borderColor: colors.cardBorder,
            }}
          />
        </View>
      </View>

      <View style={{ gap: 4, paddingHorizontal: 16, paddingTop: 10, paddingBottom: 14 }}>
        <Txt size={14.5} weight="medium" color="ink" numberOfLines={2} style={{ lineHeight: 20 }}>
          {link.title}
        </Txt>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          <GlobeIcon size={13} color={colors.muted} />
          <Txt size={12.5} color="muted" numberOfLines={1} style={{ flexShrink: 1 }}>
            {subtitle}
          </Txt>
        </View>
      </View>
    </PressableScale>
  );
}
