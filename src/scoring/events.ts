import { z } from 'zod';

const amount = z
  .union([z.number().finite().nonnegative(), z.string().regex(/^\d{1,12}(\.\d{1,8})?$/)])
  .transform((v) => (typeof v === 'number' ? normalizeNumber(v) : v))
  .refine((v) => v !== null && /^\d{1,12}(\.\d{1,8})?$/.test(v), 'at most 12 integer and 8 fractional digits')
  .transform((v) => v as string);

function normalizeNumber(n: number): string | null {
  const s = n.toFixed(8).replace(/\.?0+$/, '');
  return Number(s) === n ? s : null;
}

const id = z.string().trim().min(1).max(128);

export const betSettledSchema = z
  .object({
    betId: id,
    playerId: id,
    currency: z.string().regex(/^[A-Z]{3,5}$/),
    stake: amount.refine((v) => Number(v) > 0, 'stake must be positive'),
    winAmount: amount,
    settledAt: z.iso.datetime({ offset: true }),
  });

export const betRollbackSchema = z.object({ betId: id });

/** JSON.parse that keeps numeric tokens as their exact source text, so 12.70 never passes through a float. */
export function parseEventJson(raw: string): unknown {
  return JSON.parse(raw, (_key, value: unknown, context?: { source?: string }) =>
    typeof value === 'number' && context?.source !== undefined ? context.source : value,
  );
}

export type BetSettled = z.infer<typeof betSettledSchema>;
export type BetRollback = z.infer<typeof betRollbackSchema>;
