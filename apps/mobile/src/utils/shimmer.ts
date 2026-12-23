const MAX_CHUNKS = 40;
/** Latin letters, digits and punctuation: scripts where a letter looks the same on its own. */
const SPLITTABLE = /^[\u0020-\u024f\u2010-\u2027]+$/;

/**
 * Splits a label into the pieces that change color one after another. Text that would break when
 * split (emoji, Arabic, combining accents) stays whole.
 */
export function shimmerChunks(text: string): string[] {
  if (!SPLITTABLE.test(text)) return [text];
  // A space travels with the letter after it: on its own, or at the end of a piece, it has no width.
  const letters = text.match(/\s*\S/g) ?? [text];
  const size = Math.ceil(letters.length / MAX_CHUNKS);
  const chunks: string[] = [];
  for (let i = 0; i < letters.length; i += size) chunks.push(letters.slice(i, i + size).join(''));
  return chunks;
}
