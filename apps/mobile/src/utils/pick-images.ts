import * as Crypto from 'expo-crypto';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import * as ImagePicker from 'expo-image-picker';
import type { ChatAttachment } from '@/api/types';

/** Longest side sent to the model; keeps a photo well under the server's size limit. */
const MAX_SIDE = 1600;

async function toJpeg(asset: ImagePicker.ImagePickerAsset, width: number): Promise<string> {
  const image = await ImageManipulator.manipulate(asset.uri)
    .resize({ width: Math.min(width, asset.width) })
    .renderAsync();
  const saved = await image.saveAsync({ format: SaveFormat.JPEG, compress: 0.8, base64: true });
  if (!saved.base64) throw new Error('Could not read that image.');
  return saved.base64;
}

async function pick(source: 'library' | 'camera', options: ImagePicker.ImagePickerOptions) {
  if (source === 'library') return ImagePicker.launchImageLibraryAsync(options);
  const permission = await ImagePicker.requestCameraPermissionsAsync();
  if (!permission.granted) throw new Error('Allow camera access for Eevee in Settings to take a photo.');
  return ImagePicker.launchCameraAsync(options);
}

export async function pickChatImages(source: 'library' | 'camera', limit: number): Promise<ChatAttachment[]> {
  const result = await pick(source, {
    mediaTypes: ['images'],
    allowsMultipleSelection: source === 'library',
    selectionLimit: limit,
  });
  if (result.canceled) return [];
  return Promise.all(
    result.assets.slice(0, limit).map(async (asset) => {
      const ratio = Math.min(1, MAX_SIDE / Math.max(asset.width, asset.height));
      return {
        id: Crypto.randomUUID(),
        name: asset.fileName ?? 'Image',
        mimeType: 'image/jpeg',
        dataBase64: await toJpeg(asset, Math.round(asset.width * ratio)),
      };
    }),
  );
}

/** A square 256px picture as a data URL, or null if the person cancels. */
export async function pickProfileImage(): Promise<string | null> {
  const result = await pick('library', { mediaTypes: ['images'], allowsEditing: true, aspect: [1, 1] });
  const asset = result.canceled ? undefined : result.assets[0];
  return asset ? `data:image/jpeg;base64,${await toJpeg(asset, 256)}` : null;
}
