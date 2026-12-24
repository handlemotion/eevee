import { CHAT_CARD_PHONE_MAX_WIDTH, linkHostOf, MESSAGE_BUBBLE, type ChatLinkAttachment } from '@eevee/shared';
import { Image } from 'expo-image';
import { useEffect, useState } from 'react';
import { View } from 'react-native';
import { useTheme } from '@/theme';
import { ArrowUpRightIcon, GlobeIcon } from './icons';
import { Favicon, Txt } from './kit';
import { PressableScale } from './pressable-scale';
import { openLink } from './rich-text';

function isSafeLinkImage(src: string | undefined): src is string {
  return Boolean(src && (src.startsWith('data:image/') || /^https?:\/\//i.test(src)));
}

/**
 * An Open Graph link preview attachment card sent by Eevee.
 * Matches ChatFile's 24px continuous card surface: full-bleed OG banner when featured
 * (single link with an image), or a compact horizontal OG thumbnail row for multi-link sets.
 */
export function ChatLink({ link, featured = false }: { link: ChatLinkAttachment; featured?: boolean }) {
  const { colors } = useTheme();
  const [imageFailed, setImageFailed] = useState(false);

  useEffect(() => {
    setImageFailed(false);
  }, [link.imageUrl]);

  const host = linkHostOf(link.url);
  const siteLabel = link.siteName?.trim() || host;
  const hasImage = !imageFailed && isSafeLinkImage(link.imageUrl);
  const showHero = featured && hasImage;
  const faviconTarget = link.faviconUrl || link.url;

  if (showHero) {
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
        <View
          style={{
            width: '100%',
            aspectRatio: 1.91,
            maxHeight: 184,
            backgroundColor: colors.eeveeBubble,
            borderBottomWidth: 1,
            borderBottomColor: colors.rowDivider,
          }}
        >
          <Image
            source={link.imageUrl}
            contentFit="cover"
            style={{ width: '100%', height: '100%' }}
            onError={() => setImageFailed(true)}
            accessible={false}
          />
        </View>
        <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 12, paddingHorizontal: 16, paddingVertical: 12 }}>
          <View style={{ flex: 1, gap: 4 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              <Favicon url={faviconTarget} name={siteLabel} size={14} />
              <Txt size={12} color="muted" numberOfLines={1} style={{ flexShrink: 1 }}>
                {siteLabel}
              </Txt>
            </View>
            <Txt size={14.5} weight="medium" color="ink" numberOfLines={2} style={{ lineHeight: 20 }}>
              {link.title}
            </Txt>
            {link.description ? (
              <Txt size={12.5} color="muted" numberOfLines={2} style={{ lineHeight: 17.5 }}>
                {link.description}
              </Txt>
            ) : null}
          </View>
          <View
            style={{
              marginTop: 2,
              width: 30,
              height: 30,
              borderRadius: 15,
              alignItems: 'center',
              justifyContent: 'center',
              backgroundColor: colors.btnBg,
            }}
          >
            <ArrowUpRightIcon size={15} color={colors.muted} />
          </View>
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
        flexDirection: 'row',
        alignItems: 'center',
        gap: 12,
        paddingHorizontal: 14,
        paddingVertical: 11,
      }}
    >
      {hasImage ? (
        <View
          style={{
            width: 48,
            height: 48,
            borderRadius: 12,
            borderCurve: 'continuous',
            borderWidth: 1,
            borderColor: colors.cardBorder,
            backgroundColor: colors.eeveeBubble,
            overflow: 'hidden',
          }}
        >
          <Image
            source={link.imageUrl}
            contentFit="cover"
            style={{ width: '100%', height: '100%' }}
            onError={() => setImageFailed(true)}
            accessible={false}
          />
        </View>
      ) : (
        <View
          style={{
            width: 36,
            height: 36,
            borderRadius: 10,
            borderCurve: 'continuous',
            alignItems: 'center',
            justifyContent: 'center',
            backgroundColor: colors.btnBg,
          }}
        >
          {faviconTarget ? (
            <Favicon url={faviconTarget} name={siteLabel} size={20} />
          ) : (
            <GlobeIcon size={17} color={colors.muted} />
          )}
        </View>
      )}

      <View style={{ flex: 1, gap: 2 }}>
        <Txt size={14} weight="medium" color="ink" numberOfLines={link.description ? 1 : 2}>
          {link.title}
        </Txt>
        {link.description ? (
          <Txt size={12.5} color="muted" numberOfLines={1}>
            {link.description}
          </Txt>
        ) : null}
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
          {hasImage ? <Favicon url={faviconTarget} name={siteLabel} size={12} /> : null}
          <Txt size={12} color="muted" numberOfLines={1} style={{ flexShrink: 1 }}>
            {siteLabel}
          </Txt>
        </View>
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
        <ArrowUpRightIcon size={15} color={colors.muted} />
      </View>
    </PressableScale>
  );
}
