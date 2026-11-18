import { ConfigurationError } from './errors.js';
import type { SecretKind } from './secrets.js';

const NAMES: Readonly<Record<SecretKind, { name: string; option: string; neutral: string; variable: string }>> = {
  api: { name: 'API key', option: 'apiKey', neutral: 'api_key', variable: 'WT15_API_KEY' },
  metrics: { name: 'metrics token', option: 'metricsToken', neutral: 'metrics_token', variable: 'WT15_METRICS_TOKEN' },
  logs: { name: 'logs token', option: 'logsToken', neutral: 'logs_token', variable: 'WT15_LOGS_TOKEN' },
};

/** The environment variable that takes a kind of credential. */
export function variableFor(option: string): string | null {
  return Object.values(NAMES).find((n) => n.option === option)?.variable ?? null;
}

/** The refusal of a call whose credential is not configured: it names the option, its snake_case form and the environment variable. */
export function missingCredential(kind: SecretKind): ConfigurationError {
  const n = NAMES[kind];
  return new ConfigurationError(
    `This call needs the ${n.name} (\`${n.option}\` / \`${n.neutral}\`, or the ${n.variable} environment variable), which is not configured.`,
    n.option,
  );
}
