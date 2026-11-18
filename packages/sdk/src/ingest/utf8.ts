const ENCODER = new TextEncoder();

/** The length of a string in UTF-8 bytes. */
export function byteLength(text: string): number {
  return ENCODER.encode(text).byteLength;
}

/** The string with every lone surrogate made U+FFFD. */
export function wellFormed(text: string): string {
  return text.toWellFormed();
}

/** The most of `text` that fits in `max` UTF-8 bytes, cut on a character boundary. */
export function cutUtf8(text: string, max: number): string {
  if (byteLength(text) <= max) return text;
  let end = Math.min(text.length, max);
  while (end > 0 && byteLength(text.slice(0, end)) > max) {
    end -= 1;
  }
  // do not leave half of a surrogate pair
  const last = text.charCodeAt(end - 1);
  if (end > 0 && last >= 0xd800 && last <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

/** The bytes of a string as UTF-8. */
export function utf8(text: string): Uint8Array {
  return ENCODER.encode(text);
}

/** The lower-case hex SHA-256 of some bytes. */
export async function sha256Hex(bytes: Uint8Array | string): Promise<string> {
  const data = typeof bytes === 'string' ? ENCODER.encode(bytes) : bytes;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** `n` random bytes as lower-case hex. */
export function randomHex(n: number): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** A gzip of some text, by `CompressionStream`. */
export async function gzip(text: string): Promise<Uint8Array> {
  const stream = new Blob([ENCODER.encode(text)]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
