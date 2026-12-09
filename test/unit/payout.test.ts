import Big from 'big.js';
import { resolveRound, type RoundBet } from '../../src/game/payout.js';

const bets: RoundBet[] = [
  { betId: 'a', side: 'up', stake: '10' },
  { betId: 'b', side: 'up', stake: '20' },
  { betId: 'c', side: 'down', stake: '70' },
];

const total = (values: Iterable<string>) => [...values].reduce((sum, v) => sum.plus(v), new Big(0));

describe('resolveRound', () => {
  it('pays winners whole cents and gives the leftover cent to the largest remainder', () => {
    const out = resolveRound(bets, '100000', '100001', '0.05');
    expect(out.kind).toBe('resolved');
    if (out.kind !== 'resolved') return;
    expect(out.winningSide).toBe('up');
    expect(out.fee).toBe('5.00');
    expect(out.payouts.get('a')).toBe('31.67');
    expect(out.payouts.get('b')).toBe('63.33');
    expect(out.payouts.get('c')).toBe('0.00');
  });

  it('breaks equal remainders by betId', () => {
    const out = resolveRound(
      [
        { betId: 'y', side: 'down', stake: '1' },
        { betId: 'x', side: 'down', stake: '1' },
        { betId: 'z', side: 'down', stake: '1' },
        { betId: 'u', side: 'up', stake: '0.01' },
      ],
      '2',
      '1',
      '0',
    );
    if (out.kind !== 'resolved') throw new Error('expected resolved');
    expect(Object.fromEntries(out.payouts)).toEqual({ x: '1.01', y: '1.00', z: '1.00', u: '0.00' });
  });

  it('keeps payouts + fee equal to the pool on random rounds', () => {
    let seed = 7;
    const rand = () => (seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31;
    for (let round = 0; round < 500; round++) {
      const roundBets: RoundBet[] = Array.from({ length: 2 + Math.floor(rand() * 12) }, (_, i) => ({
        betId: `b${i}`,
        side: i === 0 ? 'up' : i === 1 ? 'down' : rand() < 0.5 ? 'up' : 'down',
        stake: (1 + Math.floor(rand() * 100_000) / 100).toFixed(2),
      }));
      const fee = ['0', '0.05', '0.033', '0.5'][round % 4]!;
      const out = resolveRound(roundBets, '100', rand() < 0.5 ? '99' : '101', fee);
      if (out.kind !== 'resolved') throw new Error('expected resolved');
      const pool = total(roundBets.map((b) => b.stake));
      expect(total(out.payouts.values()).plus(out.fee).eq(pool)).toBe(true);
      expect(new Big(out.fee).lte(pool.times(fee))).toBe(true);
      for (const value of out.payouts.values()) expect(value).toMatch(/^\d+\.\d{2}$/);
    }
  });

  it('cancels when price is unchanged', () => {
    expect(resolveRound(bets, '100000.5', '100000.50', '0.05')).toEqual({ kind: 'cancelled', reason: 'price_unchanged' });
  });

  it('cancels when nobody bet on one side', () => {
    expect(resolveRound(bets.slice(0, 2), '1', '2', '0.05')).toEqual({ kind: 'cancelled', reason: 'one_sided' });
  });
});
