import Big from 'big.js';

export type Side = 'up' | 'down';

export interface RoundBet {
  betId: string;
  side: Side;
  stake: string;
}

export type RoundOutcome =
  | { kind: 'cancelled'; reason: 'price_unchanged' | 'one_sided' }
  | { kind: 'resolved'; winningSide: Side; payouts: Map<string, string> };

/** Pari-mutuel: winners share the whole pool minus the fee, pro rata to their stakes. */
export function resolveRound(bets: RoundBet[], lockPrice: string, closePrice: string, fee: number): RoundOutcome {
  const pools = { up: new Big(0), down: new Big(0) };
  for (const bet of bets) pools[bet.side] = pools[bet.side].plus(bet.stake);

  if (new Big(closePrice).eq(lockPrice)) return { kind: 'cancelled', reason: 'price_unchanged' };
  if (pools.up.eq(0) || pools.down.eq(0)) return { kind: 'cancelled', reason: 'one_sided' };

  const winningSide: Side = new Big(closePrice).gt(lockPrice) ? 'up' : 'down';
  const prize = pools.up.plus(pools.down).times(new Big(1).minus(fee));
  const payouts = new Map<string, string>();
  for (const bet of bets) {
    const win = bet.side === winningSide ? new Big(bet.stake).times(prize).div(pools[winningSide]).round(8, Big.roundDown) : new Big(0);
    payouts.set(bet.betId, win.toString());
  }
  return { kind: 'resolved', winningSide, payouts };
}
