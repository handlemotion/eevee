/** Stored as the text of a message that is only images, for places that can show nothing but text. */
export const ATTACHMENT_ONLY_TEXT = '[attachment]';

/** The text to show in a sent message's bubble: none when the message is only images. */
export function sentMessageText(text: string, hasImages: boolean): string {
  return hasImages && text === ATTACHMENT_ONLY_TEXT ? '' : text;
}
