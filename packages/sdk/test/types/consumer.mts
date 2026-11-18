// A consumer's file: it imports the built package as a customer does, under each resolution the package serves (D2, D3).
import { Health, VERSION, toDate } from '@watchtower15/sdk';
import type { RequestOptions, ServersView } from '@watchtower15/sdk';

export const version: string = VERSION;
export const when: Date = toDate(0);
export const health: Health = 'critical';
export const known: Health = Health.Healthy;
export const options: RequestOptions = { timeout: 1000, maxRetries: 1 };
export type Server = ServersView;
