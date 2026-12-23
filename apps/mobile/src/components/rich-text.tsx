import * as Clipboard from 'expo-clipboard';
import * as WebBrowser from 'expo-web-browser';
import { ScrollView, Text, View, type TextStyle } from 'react-native';
import { fonts, useTheme } from '@/theme';
import type { TextBlock, TextSpan } from '@/utils/chat-text';
import { Button, Txt } from './kit';

export function openLink(url: string) {
  void WebBrowser.openBrowserAsync(url).catch(() => undefined);
}

function Spans({ spans, link }: { spans: TextSpan[]; link: string }) {
  return spans.map((span, i) => {
    const { href } = span;
    if (!href && !span.bold && !span.italic && !span.code) return span.text;
    return (
      <Text
        key={i}
        {...(href ? { onPress: () => openLink(href), accessibilityRole: 'link' as const } : {})}
        style={{
          ...(href ? { color: link, textDecorationLine: 'underline' as const } : {}),
          ...(span.bold ? { fontFamily: fonts.semibold } : {}),
          ...(span.italic ? { fontStyle: 'italic' as const } : {}),
          ...(span.code ? { fontFamily: fonts.mono } : {}),
        }}
      >
        {span.text}
      </Text>
    );
  });
}

export function RichText({ blocks, style, linkColor, onPress, onLongPress }: { blocks: TextBlock[]; style: TextStyle; linkColor?: string; onPress?: () => void; onLongPress?: () => void }) {
  const { colors } = useTheme();
  const link = linkColor ?? colors.link;
  // Task results can be selected; chat bubbles use long press to copy instead.
  const selectable = !onLongPress;
  return (
    <View style={{ gap: 10 }}>
      {blocks.map((block, i) => {
        switch (block.kind) {
          case 'paragraph':
          case 'heading':
            return (
              <Text key={i} selectable={selectable} onPress={onPress} onLongPress={onLongPress} suppressHighlighting style={[style, block.kind === 'heading' ? { fontFamily: fonts.semibold } : null]}>
                <Spans spans={block.spans} link={link} />
              </Text>
            );
          case 'list':
            return (
              <View key={i} style={{ gap: 4 }}>
                {block.items.map((item, n) => (
                  <View key={n} style={{ flexDirection: 'row', gap: 8 }}>
                    <Text style={style}>{block.ordered ? `${n + 1}.` : '•'}</Text>
                    <Text selectable={selectable} onPress={onPress} onLongPress={onLongPress} suppressHighlighting style={[style, { flexShrink: 1 }]}>
                      <Spans spans={item} link={link} />
                    </Text>
                  </View>
                ))}
              </View>
            );
          case 'code':
            return (
              <View key={i} style={{ borderRadius: 10, borderCurve: 'continuous', backgroundColor: colors.inputBg }}>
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
              <ScrollView key={i} horizontal>
                <View>
                  {[block.header, ...block.rows].map((row, r) => (
                    <View key={r} style={{ flexDirection: 'row', borderBottomWidth: 1, borderColor: colors.rowDivider }}>
                      {row.map((cell, c) => (
                        <Text
                          key={c}
                          selectable
                          style={[style, { width: 150, paddingVertical: 8, paddingRight: 12 }, r === 0 ? { fontFamily: fonts.semibold } : null]}
                        >
                          <Spans spans={cell} link={link} />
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
