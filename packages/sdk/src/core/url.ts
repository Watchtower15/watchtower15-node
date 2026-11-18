import { ConfigurationError } from './errors.js';

/**
 * A base URL: `https`, or `http` for `localhost`, `127.0.0.1` and `[::1]` only; no user-info, query or fragment; a trailing `/` dropped (D6, as PHP's `baseUrl()`).
 *
 * @throws ConfigurationError naming the option
 */
export function checkBaseUrl(value: string, option: string): string {
  const text = value.trim();
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new ConfigurationError(`\`${option}\` is not a URL.`, option);
  }
  const scheme = url.protocol.replace(/:$/, '').toLowerCase();
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname.toLowerCase());
  if (scheme !== 'https' && !(scheme === 'http' && loopback)) {
    throw new ConfigurationError(`\`${option}\` must use https (http is accepted for localhost, 127.0.0.1 and [::1] only).`, option);
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '' || text.includes('?') || text.includes('#')) {
    throw new ConfigurationError(`\`${option}\` must not carry user-info, a query or a fragment.`, option);
  }
  return text.replace(/\/+$/, '');
}
