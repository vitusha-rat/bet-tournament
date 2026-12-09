import Big from 'big.js';

export type Side = 'up' | 'down';
export type CancelReason = 'price_unchanged' | 'one_sided' | 'price_unavailable';

export interface RoundBet {
  betId: string;
  side: Side;
  stake: string;
}

export type RoundOutcome =
  | { kind: 'cancelled'; reason: Exclude<CancelReason, 'price_unavailable'> }
  | { kind: 'resolved'; winningSide: Side; fee: string; payouts: Map<string, string> };

const CENT = new Big('0.01');

/**
 * Pari-mutuel in cents: the fee is rounded down once from the pool, winners get whole cents pro rata,
 * and the leftover cents go to the largest fractional remainders (ties by betId). Payouts + fee = pool.
 */
export function resolveRound(bets: RoundBet[], lockPrice: string, closePrice: string, fee: number): RoundOutcome {
  const pools = { up: new Big(0), down: new Big(0) };
  for (const bet of bets) pools[bet.side] = pools[bet.side].plus(bet.stake);

  if (new Big(closePrice).eq(lockPrice)) return { kind: 'cancelled', reason: 'price_unchanged' };
  if (pools.up.eq(0) || pools.down.eq(0)) return { kind: 'cancelled', reason: 'one_sided' };

  const winningSide: Side = new Big(closePrice).gt(lockPrice) ? 'up' : 'down';
  const pool = pools.up.plus(pools.down);
  const feeAmount = pool.times(fee).round(2, Big.roundDown);
  const prize = pool.minus(feeAmount);

  const shares = bets
    .filter((bet) => bet.side === winningSide)
    .map((bet) => {
      const exact = new Big(bet.stake).times(prize).div(pools[winningSide]);
      const cents = exact.round(2, Big.roundDown);
      return { betId: bet.betId, cents, remainder: exact.minus(cents) };
    });
  let leftover = prize.minus(shares.reduce((sum, s) => sum.plus(s.cents), new Big(0))).div(CENT).toNumber();
  const byRemainder = [...shares].sort((a, b) => b.remainder.cmp(a.remainder) || (a.betId < b.betId ? -1 : a.betId > b.betId ? 1 : 0));
  for (const share of byRemainder) {
    if (leftover <= 0) break;
    share.cents = share.cents.plus(CENT);
    leftover--;
  }

  const payouts = new Map<string, string>(bets.map((bet) => [bet.betId, '0.00']));
  for (const share of shares) payouts.set(share.betId, share.cents.toFixed(2));
  return { kind: 'resolved', winningSide, fee: feeAmount.toFixed(2), payouts };
}
