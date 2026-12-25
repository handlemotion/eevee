import { requireOptionalNativeModule, type NativeModule } from 'expo';
import * as Crypto from 'expo-crypto';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import * as ImagePicker from 'expo-image-picker';
import type { ChatAttachment } from '@/api/types';

type NativeLoadedPhoto = { id: string; uri: string; mime: string; name: string; width: number; height: number } | { id: string; error: string };
type PickerEvents = {
  onPick: (e: { session: number; id: string; name: string }) => void;
  onRemove: (e: { session: number; id: string }) => void;
  onLoad: (e: NativeLoadedPhoto & { session: number }) => void;
  onHeight: (e: { session: number; height: number; duration: number }) => void;
  onAction: (e: { session: number; action: string }) => void;
};
declare class EeveePhotoPicker extends NativeModule<PickerEvents> {
  open(options: { session: number; limit: number; selected: string[] }): Promise<void>;
  close(): void;
}
const nativePicker = requireOptionalNativeModule<EeveePhotoPicker>('EeveePhotoPicker');
let pickerSessions = 0;

/** Longest side sent to the model; keeps a photo well under the server's size limit. */
const MAX_SIDE = 1600;

async function uriToJpeg(uri: string, width: number, height: number): Promise<string> {
  const ratio = Math.min(1, MAX_SIDE / Math.max(width || MAX_SIDE, height || MAX_SIDE));
  const targetWidth = Math.max(1, Math.round((width || MAX_SIDE) * ratio));
  const image = await ImageManipulator.manipulate(uri)
    .resize({ width: Math.min(targetWidth, width || targetWidth) })
    .renderAsync();
  const saved = await image.saveAsync({ format: SaveFormat.JPEG, compress: 0.8, base64: true });
  if (!saved.base64) throw new Error('Could not read that image.');
  return saved.base64;
}

/** Whether the native keyboard-style photo tray is available in this iOS build. */
export const hasNativePhotoTray = !!nativePicker;

/** Opens the combined Camera + Gallery keyboard-style photo tray. */
export function openPhotoTray({
  limit,
  selected,
  pick,
  remove,
  load,
  camera,
}: {
  limit: number;
  selected: string[];
  pick: (assetId: string, name: string) => void;
  remove: (assetId: string) => void;
  load: (assetId: string, attachment: ChatAttachment | null, error?: string) => void;
  camera?: () => void;
}): Promise<void> {
  if (!nativePicker) return Promise.reject(new Error('Native photo tray unavailable.'));
  const picker = nativePicker;
  const session = ++pickerSessions;
  const pending = new Set<string>();
  let open = true;
  const end = () => {
    if (open || pending.size) return;
    for (const s of subs) s.remove();
  };
  const subs = [
    picker.addListener('onPick', (e) => {
      if (e.session !== session) return;
      pending.add(e.id);
      pick(e.id, e.name);
    }),
    picker.addListener('onRemove', (e) => {
      if (e.session !== session) return;
      pending.delete(e.id);
      remove(e.id);
      end();
    }),
    picker.addListener('onLoad', (e) => {
      if (e.session !== session || !pending.delete(e.id)) return;
      if ('error' in e) {
        load(e.id, null, e.error);
        end();
        return;
      }
      void uriToJpeg(e.uri, e.width, e.height)
        .then((dataBase64) => {
          load(e.id, { id: e.id, name: e.name, mimeType: 'image/jpeg', dataBase64 });
        })
        .catch((err) => {
          load(e.id, null, err instanceof Error ? err.message : String(err));
        })
        .finally(end);
    }),
    picker.addListener('onAction', (e) => {
      if (e.session !== session) return;
      if (e.action === 'camera') camera?.();
    }),
  ];
  return picker.open({ session, limit, selected }).finally(() => {
    open = false;
    end();
  });
}

export function closePhotoTray() {
  nativePicker?.close?.();
}

export function subscribePhotoTrayHeight(cb: (height: number, duration: number) => void): () => void {
  if (!nativePicker) return () => {};
  const sub = nativePicker.addListener('onHeight', (e) => cb(e.height, e.duration));
  return () => sub.remove();
}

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
