import { crc32 } from 'node:zlib';

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const HEX = '0123456789abcdef';

/** 64 lower-case hex characters from a seed letter, so each test credential is distinct. */
export function hex64(seed = 'a'): string {
  return seed
    .repeat(64)
    .slice(0, 64)
    .replace(/[^0-9a-f]/g, () => HEX.charAt(Math.floor(Math.random() * 16)));
}

/** A well-formed API key: `wt15ak_`, 64 hex characters and the CRC-32 of those characters in base62, six characters, zero-padded (an independent encoder). */
export function apiKey(seed = 'a'): string {
  const body = hex64(seed);
  let n = crc32(body);
  let encoded = '';
  while (n > 0) {
    encoded = BASE62.charAt(n % 62) + encoded;
    n = Math.floor(n / 62);
  }
  return `wt15ak_${body}${encoded.padStart(6, '0')}`;
}

export function metricsToken(seed = 'b'): string {
  return `wt15ms_${hex64(seed)}`;
}

export function logsToken(seed = 'c'): string {
  return `wt15ls_${hex64(seed)}`;
}
