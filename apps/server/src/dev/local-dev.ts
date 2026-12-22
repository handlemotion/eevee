/**
 * True only inside the local Vite dev server (`pnpm dev`). Vite replaces `import.meta.env.DEV`
 * with `false` in production builds, so code behind this flag is stripped from the deployed Worker.
 * Under plain Node (unit tests) `import.meta.env` is undefined, so this is false there too.
 */
export const IS_LOCAL_DEV: boolean = import.meta.env?.DEV === true;

/** Fixed sign-in code accepted by the local dev server only. */
export const DEV_OTP = '000000';

/** Account the dev sign-in link uses when no `email` query param is given. */
export const DEFAULT_DEV_EMAIL = 'rodrigo@handlemotion.com';
