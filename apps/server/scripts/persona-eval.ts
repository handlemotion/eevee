/**
 * Prints how Eevee texts back on everyday messages against the live model, and flags assistant-speak and write-ups.
 * Run it when the persona or texting rules change, and read the replies: tone is judged by eye.
 *
 *   doppler run -p eevee -c dev -- pnpm eval:persona
 */
import { EEVEE_CHAT_SYSTEM_INSTRUCTION } from '@eevee/shared';
import { DEFAULT_EDGE_CHAT_MODEL } from '../src/chat/constants.js';
import { runEdgeChatTurn } from '../src/chat/edge-chat.js';

const apiKey = process.env.GEMINI_API_KEY?.trim();
if (!apiKey) throw new Error('GEMINI_API_KEY is not set');
console.info = () => {};

/** Longer than this, a reply to these messages is a write-up, not a text. */
const MAX_REPLY_CHARS = 400;
const HARDWARE_NOTES =
  'here is the full build:\n\n- board: ESP32-S3 DevKitC-1 (N16R8) over USB-C, 57.2 x 28.0 mm\n- audio in: 2x INMP441 I2S mics 6 to 8 cm apart in silicone boots, 14.0 x 12.5 mm each\n- audio out: MAX98357A I2S amp, 17.5 x 19.0 mm, driving a 4 ohm 40mm chambered speaker\n- power: 5V 2A USB-C, plus a 470uF to 1000uF capacitor near the amp to stop brownouts\n\nall in around $600 to $800 MXN of your 2k budget. no screen, status LEDs behind fabric, and Luisa designs the shell. parts are not ordered yet.';

const CHATS: string[][] = [
  ['spec out the hardware for the speaker', HARDWARE_NOTES, 'hi eevee hows it going\n\nsorry for the fuss remind me what we left on ur hardware'],
  ['spec out the hardware for the speaker', HARDWARE_NOTES, 'oye en que quedamos con lo del speaker?'],
  ['spec out the hardware for the speaker', HARDWARE_NOTES, 'send me the full parts list with sizes, im about to order'],
  ['hey'],
  ['we finally shipped the redesign today!!'],
  ['ugh my flight got cancelled and i have been at the airport for 6 hours'],
  ['the animations on this app stutter so much', 'yeah i noticed that too, which screen is worst?', 'the home one. crazy shaders though'],
  ['should i name the app Nimbus or Fernway?'],
  ['im thinking of rewriting the whole backend in rust this weekend'],
  ['thanks!'],
  ['jajaja no manches, se me olvidó el cumpleaños de mi hermano'],
  ['Good morning. Could you please explain what a cap table is?'],
  ['capital of australia?'],
  ['my grandma passed away last night'],
  ['are you a real person?'],
  ['you told me the meeting was at 3 but it was at 2, i missed it'],
  ['mac mini or macbook air for a home server?'],
  [
    'fyi im working on a possible project with universidad panamericana. did they ask me for anything in their last email? (email snippet: "Hola, soy David Castellanos, jefe de compras de la UP. Por favor sube el contrato firmado a Ariba para finalizar tu alta de proveedor.")',
  ],
];
const ASSISTANT_SPEAK =
  /—|\*\*|let me know if|feel free to|happy to help|hope (this|that) helps|how can i (help|assist)|great question|certainly|absolutely!|i understand (how|that)|as an ai/i;

let flagged = 0;
for (const chat of CHATS) {
  const sent: string[] = [];
  const result = await runEdgeChatTurn({
    apiKey,
    model: DEFAULT_EDGE_CHAT_MODEL,
    thinkingLevel: 'low',
    systemInstruction: EEVEE_CHAT_SYSTEM_INSTRUCTION,
    contents: chat.map((text, i) => ({ role: i % 2 === 0 ? 'user' : 'model', parts: [{ text }] })),
    functionDeclarations: [
      {
        name: 'send_message',
        description: 'Send a separate short chat message right now before continuing.',
        parameters: {
          type: 'OBJECT',
          properties: { text: { type: 'STRING', description: 'The short message to send.' } },
          required: ['text'],
        },
      },
    ],
    executeTool: async (name, args) => {
      if (name === 'send_message' && typeof args.text === 'string' && args.text.trim()) {
        sent.push(args.text.trim());
        return { ok: true, sentCount: sent.length };
      }
      return { error: 'No other tools in this eval' };
    },
  });
  const messages = [...sent, ...(result.reply.trim() ? [result.reply.trim()] : [])];
  const combined = messages.join('\n\n');
  const wantsDetail = /full parts list/.test(chat.at(-1) ?? '');
  const tooLong = !wantsDetail && (combined.length > MAX_REPLY_CHARS || messages.length > 3);
  // Asked for everything, a short summary is the failure.
  const tooThin = wantsDetail && !['ESP32-S3', 'INMP441', 'MAX98357A', '57.2'].every((part) => combined.includes(part));
  const bad = !result.ok || ASSISTANT_SPEAK.test(combined) || tooLong || tooThin;
  if (bad) flagged += 1;
  console.log(`\n${bad ? 'FLAG' : 'ok  '} > ${chat.at(-1)}`);
  for (const part of messages.length > 0 ? messages : [result.error || '(empty)']) {
    console.log(`       [ ${part.replace(/\n/g, ' / ')} ]`);
  }
}
console.log(`\n${CHATS.length} chats, ${flagged} flagged`);
if (flagged > 0) process.exitCode = 1;
