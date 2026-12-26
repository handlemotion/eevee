import { CHAT_CARD_PHONE_MAX_WIDTH, LINK_GROUP, linkHostOf, MESSAGE_BUBBLE, type ChatLinkAttachment } from '@eevee/shared';
import { Image } from 'expo-image';
import { useEffect, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { useTheme } from '@/theme';
import { GlobeIcon } from './icons';
import { Favicon, Txt } from './kit';
import { PressableScale } from './pressable-scale';
import { openLink } from './rich-text';

const OG_IMAGE_INSET = 6;
const OG_IMAGE_RADIUS = MESSAGE_BUBBLE.borderRadius - OG_IMAGE_INSET;

/** The touch area needs a width of its own: without one it grows with the picture, past the screen's edge. */
const CARD_TOUCH_AREA = { width: '100%', maxWidth: CHAT_CARD_PHONE_MAX_WIDTH } as const;

function isSafeLinkImage(src: string | undefined): src is string {
  return Boolean(src && (src.startsWith('data:image/') || /^https?:\/\//i.test(src)));
}

/**
 * Open Graph link preview attachment card adapted to Eevee's 24px continuous card surface.
 * - With an OG image: slightly inset 1.91:1 image with concentric 18px corners on a white
 *   backdrop (keeping transparent light-page artwork legible in dark mode), followed by title and domain.
 * - Without an OG image (or if the image fails to load): clean single-row card with a circular
 *   favicon/globe badge, truncated title, and site · domain subtitle.
 * - `grouped`: a row inside the card that several links share, with the OG image as a small square.
 */
function ChatLink({ link, grouped = false }: { link: ChatLinkAttachment; grouped?: boolean }) {
  const { colors } = useTheme();
  const [imageFailed, setImageFailed] = useState(false);
  const [faviconFailed, setFaviconFailed] = useState(false);

  useEffect(() => {
    setImageFailed(false);
  }, [link.imageUrl]);

  useEffect(() => {
    setFaviconFailed(false);
  }, [link.faviconUrl, link.url]);

  const domain = linkHostOf(link.url);
  const rawSite = link.siteName?.trim();
  const site = rawSite && rawSite.toLowerCase() !== domain.toLowerCase() ? rawSite : undefined;
  const subtitle = site ? `${site} · ${domain}` : domain;
  const picture = !imageFailed && isSafeLinkImage(link.imageUrl) ? link.imageUrl : undefined;
  const explicitFavicon = !faviconFailed && isSafeLinkImage(link.faviconUrl) ? link.faviconUrl : undefined;

  if (!picture || grouped) {
    return (
      <PressableScale
        onPress={() => openLink(link.url)}
        accessibilityRole="link"
        accessibilityLabel={`Open ${link.title}`}
        containerStyle={grouped ? undefined : CARD_TOUCH_AREA}
        style={{
          width: '100%',
          flexDirection: 'row',
          alignItems: 'center',
          ...(grouped
            ? { gap: LINK_GROUP.gap, paddingHorizontal: LINK_GROUP.paddingX, paddingVertical: LINK_GROUP.paddingY }
            : {
                borderRadius: MESSAGE_BUBBLE.borderRadius,
                borderCurve: 'continuous',
                borderWidth: 1,
                borderColor: colors.cardBorder,
                backgroundColor: colors.cardBg,
                overflow: 'hidden',
                gap: 12,
                paddingHorizontal: 14,
                paddingVertical: 12,
              }),
        }}
      >
        {picture ? (
          <View
            style={{ width: LINK_GROUP.slot, height: LINK_GROUP.slot, borderRadius: LINK_GROUP.pictureRadius, overflow: 'hidden' }}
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
                borderRadius: LINK_GROUP.pictureRadius,
                borderWidth: 1,
                borderColor: colors.cardBorder,
              }}
            />
          </View>
        ) : (
          <View
            style={{
              margin: grouped ? (LINK_GROUP.slot - LINK_GROUP.badge) / 2 : 0,
              width: 36,
              height: 36,
              borderRadius: 18,
              backgroundColor: colors.btnBg,
              alignItems: 'center',
              justifyContent: 'center',
              overflow: 'hidden',
            }}
          >
            {explicitFavicon ? (
              <Image
                source={explicitFavicon}
                contentFit="contain"
                style={{ width: 20, height: 20, borderRadius: 4 }}
                onError={() => setFaviconFailed(true)}
                accessible={false}
              />
            ) : (
              <Favicon
                url={link.url}
                name={link.title}
                size={20}
                fallback={<GlobeIcon size={17} color={colors.muted} />}
              />
            )}
          </View>
        )}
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
      containerStyle={CARD_TOUCH_AREA}
      style={{
        width: '100%',
        borderRadius: MESSAGE_BUBBLE.borderRadius,
        borderCurve: 'continuous',
        borderWidth: 1,
        borderColor: colors.cardBorder,
        backgroundColor: colors.cardBg,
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

/** One link keeps its big preview; several share one card, a row each. */
export function ChatLinks({ links }: { links: ChatLinkAttachment[] }) {
  const { colors } = useTheme();
  if (links.length === 0) return null;
  if (links.length === 1) return <ChatLink link={links[0]!} />;
  return (
    <View
      style={{
        width: '100%',
        maxWidth: CHAT_CARD_PHONE_MAX_WIDTH,
        borderRadius: MESSAGE_BUBBLE.borderRadius,
        borderCurve: 'continuous',
        borderWidth: 1,
        borderColor: colors.cardBorder,
        backgroundColor: colors.cardBg,
        overflow: 'hidden',
      }}
    >
      {links.map((link, i) => (
        <View key={link.id}>
          {i > 0 ? (
            <View
              style={{
                height: StyleSheet.hairlineWidth,
                marginLeft: LINK_GROUP.paddingX + LINK_GROUP.slot + LINK_GROUP.gap,
                backgroundColor: colors.rowDivider,
              }}
            />
          ) : null}
          <ChatLink link={link} grouped />
        </View>
      ))}
    </View>
  );
}
