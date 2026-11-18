const WHITESPACE = new Set([' ', '\t', '\n', '\r', '\0', '\x0B']);

/** The text without the whitespace PHP's `trim()` removes by default (space, tab, LF, CR, NUL, vertical tab), as the PHP SDK's credentials are (CRED-06). */
export function trimWhitespace(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && WHITESPACE.has(text.charAt(start))) start += 1;
  while (end > start && WHITESPACE.has(text.charAt(end - 1))) end -= 1;
  return text.slice(start, end);
}
