/**
 * Prints how Eevee texts back on everyday messages against the live model, and flags assistant-speak.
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

const CHATS: string[][] = [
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
];
const ASSISTANT_SPEAK =
  /—|\*\*|let me know if|feel free to|happy to help|hope (this|that) helps|how can i (help|assist)|great question|certainly|absolutely!|i understand (how|that)|as an ai/i;

let flagged = 0;
for (const chat of CHATS) {
  const result = await runEdgeChatTurn({
    apiKey,
    model: DEFAULT_EDGE_CHAT_MODEL,
    thinkingLevel: 'low',
    systemInstruction: EEVEE_CHAT_SYSTEM_INSTRUCTION,
    contents: chat.map((text, i) => ({ role: i % 2 === 0 ? 'user' : 'model', parts: [{ text }] })),
    functionDeclarations: [],
    executeTool: async () => ({ error: 'No tools in this eval' }),
  });
  const reply = result.reply;
  const bad = !result.ok || ASSISTANT_SPEAK.test(reply);
  if (bad) flagged += 1;
  console.log(`\n${bad ? 'FLAG' : 'ok  '} > ${chat.at(-1)}`);
  for (const part of (reply || result.error || '(empty)').split(/\n{2,}/)) console.log(`       [ ${part.replace(/\n/g, ' / ')} ]`);
}
console.log(`\n${CHATS.length} chats, ${flagged} flagged`);
if (flagged > 0) process.exitCode = 1;
