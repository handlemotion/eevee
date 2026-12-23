import type { ChatAttachment } from '../api.js';
import { notify } from '../components/Toast.js';

export const MAX_CHAT_IMAGES = 6;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

function readImage(file: File): Promise<ChatAttachment | null> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onerror = () => resolve(null);
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      if (comma === -1) {
        resolve(null);
        return;
      }
      resolve({
        id: `img-${crypto.randomUUID()}`,
        name: file.name || 'Image',
        mimeType: file.type,
        dataBase64: result.slice(comma + 1),
        kind: 'image',
      });
    };
    reader.readAsDataURL(file);
  });
}

/**
 * Reads picked, pasted or dropped files into composer attachments, in order.
 * `attached` is how many the composer already holds. Says so when a file is left out.
 */
export async function readChatImages(files: File[], attached: number): Promise<ChatAttachment[]> {
  if (files.length === 0) return [];
  const images = files.filter((file) => file.type.startsWith('image/'));
  const small = images.filter((file) => file.size <= MAX_IMAGE_BYTES);
  const fitting = small.slice(0, Math.max(0, MAX_CHAT_IMAGES - attached));
  const read = (await Promise.all(fitting.map(readImage))).filter((att) => att !== null);

  if (images.length < files.length) notify.error('Only images can be attached');
  else if (small.length < images.length) notify.error('Images can be up to 8 MB');
  else if (fitting.length < small.length) notify.error(`You can send up to ${MAX_CHAT_IMAGES} images at a time`);
  else if (read.length < fitting.length) notify.error('Could not add that image');
  return read;
}
