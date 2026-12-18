import { readFileSync } from 'node:fs';

/**
 * Pure TypeScript SentencePiece Unigram Viterbi tokenizer for sherpa-onnx
 * GigaSpeech BPE/Unigram `bpe.model` files.
 *
 * Parses piece scores directly from the SentencePiece protobuf (`bpe.model`)
 * with zero native or external dependencies, so any custom English wake phrase
 * (default: "Hey Granola") converts cleanly into the exact token sequence
 * expected by `sherpa-onnx` `KeywordSpotter`.
 */

export type PieceScores = Map<string, number>;

function readVarint(buf: Uint8Array, offset: number): [number, number] {
  let result = 0;
  let shift = 0;
  let i = offset;
  while (i < buf.length) {
    const byte = buf[i++]!;
    result |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return [result >>> 0, i];
    shift += 7;
  }
  throw new Error('Unexpected EOF while reading protobuf varint');
}

export function parseSentencePieceModel(data: Uint8Array): PieceScores {
  const scores: PieceScores = new Map();
  const decoder = new TextDecoder('utf-8');
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);

  let i = 0;
  while (i < data.length) {
    const [tag, nextOffset] = readVarint(data, i);
    i = nextOffset;
    const field = tag >>> 3;
    const wire = tag & 7;

    if (wire === 2) {
      const [length, afterLen] = readVarint(data, i);
      i = afterLen;
      const end = i + length;
      if (field === 1) {
        let j = i;
        let piece: string | undefined;
        let score = 0;
        while (j < end) {
          const [innerTag, afterInnerTag] = readVarint(data, j);
          j = afterInnerTag;
          const innerField = innerTag >>> 3;
          const innerWire = innerTag & 7;
          if (innerWire === 2) {
            const [innerLen, afterInnerLen] = readVarint(data, j);
            j = afterInnerLen;
            if (innerField === 1) {
              piece = decoder.decode(data.subarray(j, j + innerLen));
            }
            j += innerLen;
          } else if (innerWire === 5) {
            if (innerField === 2) {
              score = view.getFloat32(j, true);
            }
            j += 4;
          } else if (innerWire === 0) {
            const [, afterVal] = readVarint(data, j);
            j = afterVal;
          } else if (innerWire === 1) {
            j += 8;
          } else {
            break;
          }
        }
        if (piece !== undefined) {
          scores.set(piece, score);
        }
      }
      i = end;
    } else if (wire === 0) {
      const [, afterVal] = readVarint(data, i);
      i = afterVal;
    } else if (wire === 5) {
      i += 4;
    } else if (wire === 1) {
      i += 8;
    } else {
      break;
    }
  }

  return scores;
}

export function loadSentencePieceModel(modelPath: string): PieceScores {
  return parseSentencePieceModel(readFileSync(modelPath));
}

export function encodeWordViterbi(word: string, scores: PieceScores): string[] {
  const normalized = `▁${word.toUpperCase().replace(/[^A-Z0-9']/g, '')}`;
  const n = normalized.length;
  if (n <= 1) return [];

  const dpScore = new Array<number>(n + 1).fill(Number.NEGATIVE_INFINITY);
  const dpPieces: Array<string[] | undefined> = new Array(n + 1);
  dpScore[0] = 0;
  dpPieces[0] = [];

  for (let start = 0; start < n; start++) {
    const prevPieces = dpPieces[start];
    if (prevPieces === undefined) continue;
    for (let end = start + 1; end <= n; end++) {
      const sub = normalized.slice(start, end);
      const pieceScore = scores.get(sub);
      if (pieceScore === undefined) continue;
      const candidate = dpScore[start]! + pieceScore;
      if (candidate > dpScore[end]!) {
        dpScore[end] = candidate;
        dpPieces[end] = [...prevPieces, sub];
      }
    }
  }

  return dpPieces[n] ?? [];
}

/**
 * Formats a human-readable phrase (e.g. "Hey Granola") into a sherpa-onnx
 * keywords.txt line: `▁HE Y ▁GRA N O LA @Hey_Granola`.
 */
export function formatKeywordLine(phrase: string, scores: PieceScores, label?: string): string {
  const words = phrase
    .trim()
    .split(/\s+/)
    .filter((w) => w.length > 0);
  const tokens: string[] = [];
  for (const word of words) {
    const encoded = encodeWordViterbi(word, scores);
    if (encoded.length === 0) {
      throw new Error(`Could not tokenize wake word "${word}" with the loaded SentencePiece model`);
    }
    tokens.push(...encoded);
  }
  const tag = (label ?? phrase).trim().replace(/\s+/g, '_');
  return `${tokens.join(' ')} @${tag}`;
}
