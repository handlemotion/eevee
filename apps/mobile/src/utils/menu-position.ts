export const MENU_GAP = 8;

/**
 * Where a held bubble goes so its menu fits below it, between `top` and `bottom`. It stays put when
 * there is room, and one too long to fit is cut at the end.
 */
export function menuPosition(input: { y: number; height: number; menuHeight: number; top: number; bottom: number }): {
  y: number;
  height: number;
} {
  const lowest = input.bottom - input.menuHeight - MENU_GAP;
  const height = Math.min(input.height, lowest - input.top);
  return { height, y: Math.max(input.top, Math.min(input.y, lowest - height)) };
}
