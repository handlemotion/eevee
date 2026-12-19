// Official Central Icons (@central-icons-react/round-outlined-radius-2-stroke-2)
// Rendered at 14px by default on a 24x24 viewBox (stroke-width="2" -> ~1.17px at 14px,
// matching macOS Settings / Figma weight). Always uses `-medium` variants when available.

function centralIcon(body: string, size = 14): string {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">${body}</svg>`;
}

// IconSparkle2 (sparkle-2)
export const ICON_SPARKLE = centralIcon(
  `<path d="M3 12C8 10.5 10.5 8 12 3C13.5 8 16 10.5 21 12C16 13.5 13.5 16 12 21C10.5 16 8 13.5 3 12Z" stroke="currentColor" stroke-width="2" stroke-linecap="square" stroke-linejoin="round"/>`,
);

// IconBoat (boat)
export const ICON_BOAT = centralIcon(
  `<path d="M5.45217 20.5617L3.22609 18.7809C2.48795 18.1904 2.9055 17 3.85078 17H20.1492C21.0945 17 21.5121 18.1904 20.7739 18.7809L18.5478 20.5617C18.1932 20.8454 17.7526 21 17.2984 21H6.70156C6.24742 21 5.8068 20.8454 5.45217 20.5617Z" stroke="currentColor" stroke-width="2" stroke-linecap="square" stroke-linejoin="round"/><path d="M13 17V3.76619C13 2.9889 12.1677 2.53205 11.5397 2.99012C9.49526 4.48146 5.83058 7.55954 4.04679 11.5511C3.75043 12.2142 4.31654 12.8988 5.0397 12.8307C9.22866 12.4362 13.8692 12.5123 18.0489 12.8648C18.7486 12.9238 19.2984 12.2708 19.0429 11.6168C17.8433 8.54607 15.6843 6.31061 13.5 5" stroke="currentColor" stroke-width="2" stroke-linecap="square" stroke-linejoin="round"/>`,
);

// IconChevronGrabberVertical (chevron-grabber-vertical)
export const ICON_CHEVRON_GRABBER_VERTICAL = centralIcon(
  `<path d="M8 8.99985L11.2929 5.70696C11.6834 5.31643 12.3166 5.31643 12.7071 5.70696L16 8.99985" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><path d="M8 15L11.2929 18.2929C11.6834 18.6834 12.3166 18.6834 12.7071 18.2929L16 15" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>`,
);

// IconChevronRightMedium (chevron-right-medium)
export const ICON_CHEVRON_RIGHT_MEDIUM = centralIcon(
  `<path d="M9.5 18L15.5 12L9.5 6" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>`,
);

// IconChevronDownMedium (chevron-down-medium)
export const ICON_CHEVRON_DOWN_MEDIUM = centralIcon(
  `<path d="M6 9.5L12 15.5L18 9.5" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>`,
);

// IconPlusMedium (plus-medium)
export const ICON_PLUS_MEDIUM = centralIcon(
  `<path d="M12 5.5V12M12 12V18.5M12 12H5.5M12 12H18.5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>`,
);

// IconArrowRotateClockwise (arrow-rotate-clockwise)
export const ICON_REFRESH = centralIcon(
  `<path d="M19.5165 14.6667C18.4182 17.7738 15.4549 20 11.9717 20C7.5534 20 3.97168 16.4183 3.97168 12C3.97168 7.58172 7.5534 4 11.9717 4C15.0676 4 17 5.5 19 8" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><path d="M19 4V8H15" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>`,
);

// IconMoon (filled, @central-icons-react/round-filled-radius-2-stroke-2)
export const ICON_MOON = centralIcon(
  `<path d="M12.0517 3.59971C12.2712 3.28123 12.2873 2.86472 12.0931 2.53021C11.8989 2.19569 11.5292 2.00315 11.1438 2.03581C6.0214 2.46985 2 6.76372 2 11.9979C2 17.5197 6.47632 21.996 11.9981 21.996C17.2324 21.996 21.5264 17.9745 21.9602 12.8519C21.9929 12.4664 21.8003 12.0968 21.4658 11.9026C21.1313 11.7084 20.7148 11.7246 20.3963 11.9441C19.4302 12.61 18.2602 12.9998 16.9961 12.9998C13.6824 12.9998 10.9961 10.3135 10.9961 6.99976C10.9961 5.73577 11.3858 4.56582 12.0517 3.59971Z" fill="currentColor"/>`,
);

// IconSun (filled, @central-icons-react/round-filled-radius-2-stroke-2)
export const ICON_SUN = centralIcon(
  `<path d="M13 2C13 1.44772 12.5523 1 12 1C11.4477 1 11 1.44772 11 2V3C11 3.55228 11.4477 4 12 4C12.5523 4 13 3.55228 13 3V2Z" fill="currentColor"/><path d="M13 21C13 20.4477 12.5523 20 12 20C11.4477 20 11 20.4477 11 21V22C11 22.5523 11.4477 23 12 23C12.5523 23 13 22.5523 13 22V21Z" fill="currentColor"/><path d="M19.777 4.22295C20.1675 4.61347 20.1675 5.24664 19.777 5.63716L19.0669 6.34716C18.6764 6.73768 18.0433 6.73768 17.6527 6.34716C17.2622 5.95664 17.2622 5.32347 17.6527 4.93295L18.3627 4.22295C18.7533 3.83242 19.3864 3.83242 19.777 4.22295Z" fill="currentColor"/><path d="M6.34726 19.0671C6.73779 18.6766 6.73779 18.0434 6.34726 17.6529C5.95674 17.2624 5.32357 17.2624 4.93305 17.6529L4.22305 18.3629C3.83253 18.7534 3.83253 19.3866 4.22305 19.7771C4.61357 20.1676 5.24674 20.1676 5.63726 19.7771L6.34726 19.0671Z" fill="currentColor"/><path d="M20 12C20 11.4477 20.4477 11 21 11H22C22.5523 11 23 11.4477 23 12C23 12.5523 22.5523 13 22 13H21C20.4477 13 20 12.5523 20 12Z" fill="currentColor"/><path d="M2 11C1.44772 11 1 11.4477 1 12C1 12.5523 1.44772 13 2 13H3C3.55228 13 4 12.5523 4 12C4 11.4477 3.55228 11 3 11H2Z" fill="currentColor"/><path d="M17.6527 17.6529C18.0433 17.2624 18.6764 17.2624 19.0669 17.6529L19.777 18.3629C20.1675 18.7534 20.1675 19.3866 19.777 19.7771C19.3864 20.1676 18.7533 20.1676 18.3627 19.7771L17.6527 19.0671C17.2622 18.6766 17.2622 18.0434 17.6527 17.6529Z" fill="currentColor"/><path d="M5.63726 4.22295C5.24674 3.83242 4.61357 3.83242 4.22305 4.22295C3.83253 4.61347 3.83253 5.24664 4.22305 5.63716L4.93305 6.34716C5.32357 6.73768 5.95674 6.73768 6.34726 6.34716C6.73779 5.95664 6.73779 5.32347 6.34726 4.93295L5.63726 4.22295Z" fill="currentColor"/><path d="M7.75736 7.75736C10.1005 5.41421 13.8995 5.41421 16.2426 7.75736C18.5858 10.1005 18.5858 13.8995 16.2426 16.2426C13.8995 18.5858 10.1005 18.5858 7.75736 16.2426C5.41421 13.8995 5.41421 10.1005 7.75736 7.75736Z" fill="currentColor"/>`,
);

// IconMacbook (filled, @central-icons-react/round-filled-radius-2-stroke-2)
export const ICON_MACBOOK = centralIcon(
  `<path d="M24 18C24 19.6569 22.6569 21 21 21H3C1.34315 21 0 19.6569 0 18C0 17.4477 0.447715 17 1 17H23C23.5523 17 24 17.4477 24 18Z" fill="currentColor"/><path d="M22 15H2V6C2 4.34315 3.34315 3 5 3H19C20.6569 3 22 4.34315 22 6V15Z" fill="currentColor"/>`,
);

// IconKey2 (key-2)
export const ICON_KEY = centralIcon(
  `<path d="M15.4 8.5H15.5H15.6M16 8.5C16 8.77614 15.7761 9 15.5 9C15.2239 9 15 8.77614 15 8.5C15 8.22386 15.2239 8 15.5 8C15.7761 8 16 8.22386 16 8.5Z" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><path d="M21 8.5C21 11.5376 18.5376 14 15.5 14C15.0391 14 14.5914 13.9433 14.1635 13.8365L12.5 15.5H10V18L8.58579 19.4142C8.21071 19.7893 7.70201 20 7.17157 20H5C4.44772 20 4 19.5523 4 19V16.8284C4 16.298 4.21071 15.7893 4.58579 15.4142L10.1635 9.83649C10.0567 9.40863 10 8.96094 10 8.5C10 5.46243 12.4624 3 15.5 3C18.5376 3 21 5.46243 21 8.5Z" stroke="currentColor" stroke-width="2" stroke-linecap="square" stroke-linejoin="round"/>`,
);
