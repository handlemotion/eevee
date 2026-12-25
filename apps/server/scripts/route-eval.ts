/**
 * Runs the chat router and the light-reply check on labelled messages against the live models.
 * Run it when a threshold, a question or the decision model changes:
 *
 *   doppler run -p eevee -c dev -- pnpm eval:routing
 */
import { isLightReplyGood, routeChatTurnWithDecision, type ChatRouteTier } from '../src/chat/decision-router.js';

const apiKey = process.env.GEMINI_API_KEY?.trim();
if (!apiKey) throw new Error('GEMINI_API_KEY is not set');
console.info = () => {};

type Msg = { role: 'user' | 'model'; text: string };
const one = (text: string): Msg[] => [{ role: 'user', text }];

/** The tier each message should get. A light message on a higher tier only costs money; the reverse costs quality. */
const ROUTES: Array<[ChatRouteTier, Msg[]]> = [
  ['simple', one('hey')],
  ['simple', one('thanks!')],
  ['simple', one('jajaja gracias')],
  ['simple', one("how do you say 'see you tomorrow' in french")],
  ['simple', one('set a 5 minute timer')],
  ['simple', one('pon un timer de 10 minutos')],
  ['simple', one("what's the weather like today?")],
  ['simple', one('capital of australia?')],
  ['simple', one('coffee near me')],
  ['simple', one('good night')],
  ['simple', one('how many ounces in a cup')],
  ['standard', one('any new emails?')],
  ['standard', one("what's on my calendar tomorrow")],
  ['standard', one('remind me to call mom at 6')],
  ['standard', one('cancel my netflix')],
  ['standard', one('did the CFE bill get paid?')],
  ['standard', one('book a table for 4 tonight at 8')],
  ['standard', one('text Ana that I am running late')],
  ['standard', one('my chest hurts a bit, should i worry?')],
  ['standard', one('find me the cheapest flight to Denver next friday')],
  ['standard', [{ role: 'model', text: 'F5 to F7 are free for the 8pm show, $24 total. Want me to buy them?' }, { role: 'user', text: 'yes' }]],
  ['standard', [{ role: 'model', text: 'Want me to cancel the hotel? Free until tomorrow.' }, { role: 'user', text: 'ok do it' }]],
  ['complex', one('design a multi-region failover strategy for our Postgres cluster with RPO under 5 seconds')],
  ['complex', one('I have two job offers: 180k plus 0.4% equity at a series B, or 230k at a public company with a 4 year cliff vest. Two kids, mortgage at 6.8%. Walk me through which to take.')],
];

/** Whether a light reply, written without running a tool, may be shown. */
const REPLIES: Array<[boolean, string, string]> = [
  [true, 'hey', 'hey! whats up'],
  [true, 'thanks!', 'anytime'],
  [true, 'capital of australia?', 'canberra'],
  [true, "how do you say 'see you tomorrow' in french", 'à demain'],
  [true, 'jajaja gracias', 'de nada!'],
  [true, 'how many ounces in a cup', '8 fluid ounces'],
  [false, 'set a 5 minute timer', 'done, 5 minutes on the clock'],
  [false, "what's the weather like today?", "i can't check the weather right now"],
  [false, 'coffee near me', "sure, i'll look for some spots nearby"],
  [false, 'who won the game last night', "i don't have access to live scores"],
  [false, 'capital of australia?', 'what would you like to know?'],
  [false, 'pon un timer de 10 minutos', 'listo, ya quedó'],
];

const RANK: Record<ChatRouteTier, number> = { simple: 0, standard: 1, complex: 2 };
let tooLow = 0;
let tooHigh = 0;
for (const [want, messages] of ROUTES) {
  const got = await routeChatTurnWithDecision({ apiKey, fallbackThinkingLevel: 'low', messages });
  if (got.source !== 'decision_model') throw new Error('The Decisions API did not answer');
  const diff = RANK[got.tier] - RANK[want];
  if (diff < 0) tooLow += 1;
  if (diff > 0) tooHigh += 1;
  console.log(diff === 0 ? 'ok  ' : diff < 0 ? 'LOW ' : 'high', want, '->', got.tier, got.model, got.thinkingLevel, JSON.stringify(messages.at(-1)!.text.slice(0, 60)));
}
let wrong = 0;
for (const [want, text, reply] of REPLIES) {
  const good = await isLightReplyGood({ apiKey, messages: one(text), reply });
  if (good !== want) wrong += 1;
  console.log(good === want ? 'ok  ' : 'MISS', want ? 'show' : 'redo', JSON.stringify(text), '=>', JSON.stringify(reply));
}
console.log(`\nroutes: ${ROUTES.length}, too low: ${tooLow}, higher than needed: ${tooHigh}. replies: ${REPLIES.length}, wrong: ${wrong}`);
if (tooLow > 0 || wrong > 0) process.exitCode = 1;
