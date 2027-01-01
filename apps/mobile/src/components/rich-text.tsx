import { faviconPath, INLINE_LINK, inlineLinkLabel, isMapUrl, MESSAGE_TEXT, MESSAGE_TYPOGRAPHY } from '@eevee/shared';
import * as Clipboard from 'expo-clipboard';
import { Image } from 'expo-image';
import * as Linking from 'expo-linking';
import * as WebBrowser from 'expo-web-browser';
import { useEffect, useState } from 'react';
import { ScrollView, Text, View, type TextStyle } from 'react-native';
import { API_URL } from '@/api/client';
import { fonts, useTheme } from '@/theme';
import type { TextBlock, TextSpan } from '@/utils/chat-text';
import { GlobeIcon, MapPinIcon } from './icons';
import { Button, Txt } from './kit';

const failedFaviconPaths = new Set<string>();

/** Opens links in the in-app browser, handing Google/Apple Maps links straight to native Maps via Universal Links. */
export function openLink(url: string) {
  if (isMapUrl(url)) {
    void Linking.openURL(url).catch(() => WebBrowser.openBrowserAsync(url).catch(() => undefined));
    return;
  }
  void WebBrowser.openBrowserAsync(url).catch(() => undefined);
}

/**
 * Inline link for Eevee messages: site favicon tied to the first letter, then lighter words
 * flowing with the sentence (no blue underline).
 */
function InlineLinkSpan({
  href,
  text,
  color,
  fontSize,
  extraStyle,
}: {
  href: string;
  text: string;
  color: string;
  fontSize: number;
  extraStyle: TextStyle;
}) {
  const path = faviconPath(href);
  const [failed, setFailed] = useState(() => !path || failedFaviconPaths.has(path));

  useEffect(() => {
    setFailed(!path || failedFaviconPaths.has(path));
  }, [path]);

  const label = inlineLinkLabel(text, href);
  const iconSize = Math.round(fontSize * INLINE_LINK.iconScale);
  const iconGap = Math.round(fontSize * INLINE_LINK.iconGapEm);
  const iconShift = Math.round(fontSize * Math.abs(INLINE_LINK.iconAlignEm));

  return (
    <Text
      onPress={() => openLink(href)}
      accessibilityRole="link"
      style={[extraStyle, { color }]}
    >
      <View
        pointerEvents="none"
        style={{
          width: iconSize + iconGap,
          height: iconSize,
          justifyContent: 'center',
          transform: [{ translateY: iconShift }],
        }}
      >
        {!failed && path ? (
          <Image
            source={`${API_URL}${path}`}
            contentFit="contain"
            style={{ width: iconSize, height: iconSize, borderRadius: INLINE_LINK.iconRadius }}
            onError={() => {
              failedFaviconPaths.add(path);
              setFailed(true);
            }}
            accessible={false}
          />
        ) : isMapUrl(href) ? (
          <MapPinIcon size={iconSize} color={color} />
        ) : (
          <GlobeIcon size={iconSize} color={color} />
        )}
      </View>
      {'\u2060'}
      {label}
    </Text>
  );
}

function Spans({
  spans,
  link,
  leadColor,
  inlineLinks,
  fontSize,
}: {
  spans: TextSpan[];
  link: string;
  leadColor?: string;
  inlineLinks: boolean;
  fontSize: number;
}) {
  return spans.map((span, i) => {
    const { href } = span;
    if (!href && !span.bold && !span.lead && !span.italic && !span.code) return span.text;
    const formatting: TextStyle = {
      ...(span.bold ? { fontFamily: fonts.semibold } : {}),
      ...(span.lead ? { fontFamily: fonts.medium, ...(leadColor ? { color: leadColor } : {}) } : {}),
      ...(span.italic ? { fontStyle: 'italic' as const } : {}),
      ...(span.code ? { fontFamily: fonts.mono } : {}),
    };
    if (href && inlineLinks) {
      return (
        <InlineLinkSpan
          key={i}
          href={href}
          text={span.text}
          color={link}
          fontSize={fontSize}
          extraStyle={formatting}
        />
      );
    }
    return (
      <Text
        key={i}
        {...(href ? { onPress: () => openLink(href), accessibilityRole: 'link' as const } : {})}
        style={{
          ...(href ? { color: link, textDecorationLine: 'underline' as const } : {}),
          ...formatting,
        }}
      >
        {span.text}
      </Text>
    );
  });
}

export function RichText({
  blocks,
  style,
  linkColor,
  leadColor,
  markerColor,
  inlineLinks = false,
  onLongPress,
}: {
  blocks: TextBlock[];
  style: TextStyle;
  linkColor?: string;
  leadColor?: string;
  markerColor?: string;
  inlineLinks?: boolean;
  onLongPress?: () => void;
}) {
  const { colors } = useTheme();
  const link = linkColor ?? (inlineLinks ? colors.inlineLink : colors.link);
  const lead = leadColor ?? colors.ink;
  const marker = markerColor ?? colors.muted;
  const fontSize = style.fontSize ?? MESSAGE_TEXT.phone.fontSize;
  // Task results can be selected; in chat bubbles a long press opens the message menu instead.
  const selectable = !onLongPress;
  const { paragraphGap, introToListGap, listItemGap } = MESSAGE_TYPOGRAPHY.phone;

  return (
    <View>
      {blocks.map((block, i) => {
        const prev = i > 0 ? blocks[i - 1] : undefined;
        const marginTop =
          i === 0
            ? 0
            : block.kind === 'list' && prev?.kind === 'paragraph'
              ? introToListGap
              : paragraphGap;
        switch (block.kind) {
          case 'paragraph':
          case 'heading':
            return (
              <Text
                key={i}
                selectable={selectable}
                onLongPress={onLongPress}
                suppressHighlighting
                style={[style, { marginTop }, block.kind === 'heading' ? { fontFamily: fonts.semibold } : null]}
              >
                <Spans spans={block.spans} link={link} leadColor={lead} inlineLinks={inlineLinks} fontSize={fontSize} />
              </Text>
            );
          case 'list':
            return (
              <View key={i} style={{ marginTop, gap: listItemGap }}>
                {block.items.map((item, n) => (
                  <View key={n} style={{ flexDirection: 'row', gap: 8 }}>
                    <Text style={[style, { color: marker }]}>{block.ordered ? `${n + 1}.` : '•'}</Text>
                    <Text selectable={selectable} onLongPress={onLongPress} suppressHighlighting style={[style, { flexShrink: 1 }]}>
                      <Spans spans={item} link={link} leadColor={lead} inlineLinks={inlineLinks} fontSize={fontSize} />
                    </Text>
                  </View>
                ))}
              </View>
            );
          case 'code':
            return (
              <View key={i} style={{ marginTop, borderRadius: 10, borderCurve: 'continuous', backgroundColor: colors.inputBg }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', padding: 10, paddingBottom: 0 }}>
                  <Txt size={12} color="muted">
                    {block.language}
                  </Txt>
                  <Button title="Copy" onPress={() => void Clipboard.setStringAsync(block.code)} />
                </View>
                <ScrollView horizontal contentContainerStyle={{ padding: 12 }}>
                  <Text selectable style={{ fontFamily: fonts.mono, fontSize: 12.5, lineHeight: 18, color: colors.text }}>
                    {block.code}
                  </Text>
                </ScrollView>
              </View>
            );
          case 'table':
            return (
              <ScrollView key={i} horizontal style={{ marginTop }}>
                <View>
                  {[block.header, ...block.rows].map((row, r) => (
                    <View key={r} style={{ flexDirection: 'row', borderBottomWidth: 1, borderColor: colors.rowDivider }}>
                      {row.map((cell, c) => (
                        <Text
                          key={c}
                          selectable
                          style={[style, { width: 150, paddingVertical: 8, paddingRight: 12 }, r === 0 ? { fontFamily: fonts.semibold } : null]}
                        >
                          <Spans spans={cell} link={link} leadColor={lead} inlineLinks={inlineLinks} fontSize={fontSize} />
                        </Text>
                      ))}
                    </View>
                  ))}
                </View>
              </ScrollView>
            );
        }
      })}
    </View>
  );
}
