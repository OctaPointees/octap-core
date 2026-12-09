import { sql } from 'drizzle-orm';
import { loyaltyTransactions } from '../schema/credits.schema.js';

/**
 * Which side of an unrecognised activity (T-L2) a loyalty transaction is, from its metadata: the
 * points it took (`TAKEN`) or OctaP giving them back (`RETURNED`). Null for every other line.
 */
export const unrecognisedSide = sql<'TAKEN' | 'RETURNED' | null>`(${loyaltyTransactions.metadata} ->> 'unrecognised')`;
