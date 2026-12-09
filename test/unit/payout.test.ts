import { resolveRound, type RoundBet } from '../../src/game/payout.js';

const bets: RoundBet[] = [
  { betId: 'a', side: 'up', stake: '10' },
  { betId: 'b', side: 'up', stake: '20' },
  { betId: 'c', side: 'down', stake: '70' },
];

describe('resolveRound', () => {
  it('splits the pool minus fee among winners pro rata', () => {
    const out = resolveRound(bets, '100000', '100001', 0.05);
    expect(out.kind).toBe('resolved');
    if (out.kind !== 'resolved') return;
    expect(out.winningSide).toBe('up');
    expect(out.payouts.get('a')).toBe('31.66666666');
    expect(out.payouts.get('b')).toBe('63.33333333');
    expect(out.payouts.get('c')).toBe('0');
  });

  it('cancels when price is unchanged', () => {
    expect(resolveRound(bets, '100000.5', '100000.50', 0.05)).toEqual({ kind: 'cancelled', reason: 'price_unchanged' });
  });

  it('cancels when nobody bet on one side', () => {
    expect(resolveRound(bets.slice(0, 2), '1', '2', 0.05)).toEqual({ kind: 'cancelled', reason: 'one_sided' });
  });
});
