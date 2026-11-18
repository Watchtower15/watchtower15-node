import { CredentialFormat } from './credentials.js';
import { ConfigurationError } from './errors.js';
import { trimWhitespace } from './text.js';

/** The three credential slots. */
export type SecretKind = 'api' | 'logs' | 'metrics';

/** A metrics token given as a function: called only when a request is about to be sent with the metrics token. */
export type MetricsTokenProvider = () => Promise<string> | string;

/** How long a token a provider returned is kept, at most, in milliseconds (PHP's `MEMO_SECONDS`). */
export const MEMO_MS = 300_000;

interface Slot {
  readonly values: Partial<Record<SecretKind, string>>;
  readonly provider: { readonly fn: MetricsTokenProvider; memo: string | null; at: number } | null;
}

const STORE_KEY = Symbol.for('watchtower15.secrets');

/**
 * The credentials, held outside every object: one `WeakMap` per process, keyed by the client, on `globalThis` under `Symbol.for('watchtower15.secrets')`,
 * defined non-enumerable and non-writable, so `inspect`, JSON and a walk of the client's properties never reach it and both builds share it (D6, D2).
 */
function store(): WeakMap<object, Slot> {
  const holder = globalThis as unknown as Record<symbol, WeakMap<object, Slot> | undefined>;
  let found = holder[STORE_KEY];
  if (found === undefined) {
    found = new WeakMap<object, Slot>();
    Object.defineProperty(globalThis, STORE_KEY, { value: found, enumerable: false, writable: false, configurable: false });
  }
  return found;
}

/** Puts a client's credentials in the store; each is already trimmed and checked. */
export function storeSecrets(
  handle: object,
  apiKey: string | null,
  metricsToken: MetricsTokenProvider | string | null,
  logsToken: string | null,
): void {
  const values: Partial<Record<SecretKind, string>> = {};
  if (apiKey !== null) values.api = apiKey;
  if (typeof metricsToken === 'string') values.metrics = metricsToken;
  if (logsToken !== null) values.logs = logsToken;
  const provider = typeof metricsToken === 'function' ? { fn: metricsToken, memo: null, at: 0 } : null;
  store().set(handle, { values, provider });
}

export function hasSecret(handle: object, kind: SecretKind): boolean {
  const slot = store().get(handle);
  return slot !== undefined && (slot.values[kind] !== undefined || (kind === 'metrics' && slot.provider !== null));
}

/** An API key or a logs token in full, for the sender alone; `null` when none is configured. */
export function getFixedSecret(handle: object, kind: 'api' | 'logs'): string | null {
  return store().get(handle)?.values[kind] ?? null;
}

/**
 * The metrics token in full: a string as given, or what the provider returns, resolved when something is about to be sent and kept for at most
 * {@link MEMO_MS} on `now` when it is a well-formed metric source token.
 *
 * @throws ConfigurationError when the provider returns an empty, malformed or other kind of token; whatever the provider itself throws goes through.
 */
export async function getMetricsToken(handle: object, now: number): Promise<string | null> {
  const slot = store().get(handle);
  if (slot === undefined) return null;
  const fixed = slot.values.metrics;
  if (fixed !== undefined) return fixed;
  const provider = slot.provider;
  if (provider === null) return null;
  if (provider.memo !== null && now - provider.at >= 0 && now - provider.at <= MEMO_MS) {
    return provider.memo;
  }
  const raw: unknown = await provider.fn();
  const token = typeof raw === 'string' ? trimWhitespace(raw) : '';
  if (token === '') {
    throw new ConfigurationError('The metrics token function returned an empty value.', 'metricsToken');
  }
  if (!CredentialFormat.isMetricsToken(token)) {
    const kind = CredentialFormat.kindOf(token);
    const what =
      kind !== null && kind !== 'metrics_token'
        ? CredentialFormat.describe(token)
        : `a value (\`${CredentialFormat.mask(token)}\`) that is not a metric source token`;
    throw new ConfigurationError(`The metrics token function returned ${what}.`, 'metricsToken');
  }
  provider.memo = token;
  provider.at = now;
  return token;
}

/** A refused provider token is never kept: the next resolution calls the function again. */
export function forgetMetricsMemo(handle: object): void {
  const slot = store().get(handle);
  if (slot?.provider != null) {
    slot.provider.memo = null;
    slot.provider.at = 0;
  }
}

/** The masked form, or `function <name>, unresolved` for a provider not yet resolved; `null` when the slot is empty. */
export function maskedSecret(handle: object, kind: SecretKind): string | null {
  const slot = store().get(handle);
  if (slot === undefined) return null;
  const fixed = slot.values[kind];
  if (fixed !== undefined) return CredentialFormat.mask(fixed);
  if (kind === 'metrics' && slot.provider !== null) {
    return slot.provider.memo === null
      ? `function ${slot.provider.fn.name === '' ? 'anonymous' : slot.provider.fn.name}, unresolved`
      : CredentialFormat.mask(slot.provider.memo);
  }
  return null;
}
