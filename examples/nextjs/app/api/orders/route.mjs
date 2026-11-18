import { after } from 'next/server';
import { createHandler } from '../../../lib/orders.mjs';

export const POST = createHandler({ after });
