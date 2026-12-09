const AMOUNT_SCALE = 8;
const SCALE = 10n ** BigInt(AMOUNT_SCALE);

function toScaled(value: string): bigint {
  const [whole = '0', frac = ''] = value.split('.');
  if (frac.length > AMOUNT_SCALE) throw new Error(`more than ${AMOUNT_SCALE} fractional digits: ${value}`);
  return BigInt(whole) * SCALE + BigInt(frac.padEnd(AMOUNT_SCALE, '0'));
}

/** Independent re-implementation of the scoring rule: floor((win - stake) * rate), never negative. Pure bigint, no floats. */
export function expectedPoints(stake: string, win: string, rate: string): number {
  const net = toScaled(win) - toScaled(stake);
  if (net <= 0n) return 0;
  return Number((net * toScaled(rate)) / (SCALE * SCALE));
}

export function formatCents(cents: number): string {
  return `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
}

export function parseRates(raw: string): Map<string, string> {
  const parsed = JSON.parse(raw) as Record<string, number | string>;
  return new Map(Object.entries(parsed).map(([code, rate]) => [code, String(rate)]));
}
