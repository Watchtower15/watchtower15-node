import { ConfigurationError } from '../core/errors.js';

/** RFC 3986 percent-encoding, as PHP's `rawurlencode`: `encodeURIComponent` leaves `!'()*` alone, so those are encoded too. */
export function encodeComponent(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function scalar(name: string, value: unknown): string {
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'string') return encodeComponent(value);
  if (value instanceof Date && !Number.isNaN(value.getTime())) return String(value.getTime());
  throw new ConfigurationError(`The parameter \`${name}\` must be a string, a number, a boolean, a date or a list of them.`, name);
}

/**
 * The query string of a call's parameters (D9, as PHP's `Operations.php:301-335`): keys sorted; `null` and `undefined` left out, in a list too; a list as
 * `name[]=v` once per item; a boolean `1` or `0`; a number as written; a `Date` as epoch milliseconds; a string percent-encoded as RFC 3986; any other value
 * refused naming the parameter. An empty string is empty, not left out.
 */
export function encodeQuery(params: Readonly<Record<string, unknown>>): string {
  const parts: string[] = [];
  for (const name of Object.keys(params).sort()) {
    const value = params[name];
    if (value === null || value === undefined) continue;
    const key = encodeComponent(name);
    if (Array.isArray(value)) {
      for (const item of value as unknown[]) {
        if (item !== null && item !== undefined) parts.push(`${key}[]=${scalar(name, item)}`);
      }
      continue;
    }
    parts.push(`${key}=${scalar(name, value)}`);
  }
  return parts.join('&');
}
