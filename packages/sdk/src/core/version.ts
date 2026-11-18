declare const __VERSION__: string | undefined;

/** The package's version, inlined at build from `package.json` (D7); `dev` when none was inlined. */
export const VERSION: string = typeof __VERSION__ === 'string' && __VERSION__ !== '' ? __VERSION__ : 'dev';
