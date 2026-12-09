import { z } from 'zod';
import { parseExactJson } from '../common/json.js';
import { isoTimestamp } from '../common/time.js';

const amount = z
  .union([z.number().finite().nonnegative(), z.string().regex(/^\d{1,12}(\.\d{1,8})?$/)])
  .transform((v) => (typeof v === 'number' ? normalizeNumber(v) : v))
  .refine((v) => v !== null && /^\d{1,12}(\.\d{1,8})?$/.test(v), 'at most 12 integer and 8 fractional digits')
  .transform((v) => v as string);

function normalizeNumber(n: number): string | null {
  const s = n.toFixed(8).replace(/\.?0+$/, '');
  return Number(s) === n ? s : null;
}

// Postgres rejects NUL, and a lone surrogate turns into U+FFFD in UTF-8, so two different ids would merge into one bet.
const id = z
  .string()
  .min(1)
  .max(128)
  .refine((v) => v.trim() === v, 'no surrounding whitespace')
  .refine((v) => !/[\p{Cc}\p{Cs}]/u.test(v), 'no control characters or unpaired surrogates');

export const betSettledSchema = z
  .object({
    betId: id,
    playerId: id,
    currency: z.string().regex(/^[A-Z]{3,5}$/),
    stake: amount.refine((v) => Number(v) > 0, 'stake must be positive'),
    winAmount: amount,
    settledAt: isoTimestamp,
  });

export const betRollbackSchema = z.object({ betId: id });

const MONEY_FIELDS = new Set(['stake', 'winAmount']);

/** Money keeps its exact source text; numeric ids stay numbers and fail validation instead of aliasing string ids. */
export const parseEventJson = (raw: string): unknown => parseExactJson(raw, MONEY_FIELDS);

export type BetSettled = z.infer<typeof betSettledSchema>;
export type BetRollback = z.infer<typeof betRollbackSchema>;
