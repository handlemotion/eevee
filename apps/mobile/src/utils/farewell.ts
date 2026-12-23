/** Spoken phrases that end a call. Same rules as the web client (lib/web-voice-call.ts). */

const EDGE_START = '(?:^|[\\s,¡!¿?.;:])';
const EDGE_END = '(?=$|[\\s,!.?.;:])';

const EXPLICIT_HANG_UP = new RegExp(
  `${EDGE_START}(?:hang up|end(?: the)? call|close(?: the)? call|stop listening|colgar|cuelga(?:le)?|cu[eé]lgale|cuelga(?: la)? llamada|termina(?:r)?(?: la)? llamada|cierra(?: la)? llamada|corta(?:r)?(?: la)? llamada|deja de escuchar|(?:ya )?puedes colgar)${EDGE_END}`,
  'i',
);

const EXPLICIT_SIGN_OFF = new RegExp(
  `${EDGE_START}(?:thanks eevee|thank you eevee|gracias eevee|that'?s all|that is all|we'?re done|i'?m done|goodbye|bye eevee|bye[- ]?bye|see ya|talk(?: to you)? later|catch you later|good ?night(?: eevee)?|adi[oó]s|chao|chau|hasta luego|hasta pronto|nos vemos|ya es todo|eso es todo|hablamos luego|hablamos pronto|buenas noches(?: eevee)?)${EDGE_END}`,
  'i',
);

const FAREWELL =
  '(?:bye[- ]?bye|bye|goodbye|talk(?: to you)? (?:later|soon)|speak(?: to you)? (?:later|soon)|chat (?:later|soon)|see (?:ya|you)(?: (?:later|soon))?|catch you later|take care|have a (?:good|great|nice) (?:one|day|night|evening)|good ?night|later|adi[oó]s|chao|chau|nos vemos|hasta luego|hasta pronto|cu[ií]date|que descanses|buenas noches|hablamos (?:luego|pronto))';

const MODEL_FAREWELL = new RegExp(
  `^[¡!]*(?:(?:oh|ok|okay|okey|alright|all right|cool|great|awesome|perfect|perfecto|got it|sounds good|sure|no problem|anytime|you'?re welcome|of course|happy to help|listo|claro|sale|vale|con gusto|de nada|por supuesto|bueno)[,!¡.\\s]+)*${FAREWELL}(?:[,!¡.\\s]+${FAREWELL})*(?:\\s+(?:for now|then|por ahora)|,\\s*[\\p{L}][\\p{L}'-]{0,20})?[.!?\\u2026]*$`,
  'iu',
);

/** How long to wait before hanging up after the person says this, or null to stay on the call. */
export function userHangUpDelay(text: string): number | null {
  if (EXPLICIT_HANG_UP.test(text)) return 700;
  if (EXPLICIT_SIGN_OFF.test(text)) return 1_500;
  return null;
}

export function isModelFarewell(text: string): boolean {
  return MODEL_FAREWELL.test(text);
}
