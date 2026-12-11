import { calculatePoints } from '../../src/scoring/points.js';
import { betSettledSchema, parseEventJson } from '../../src/scoring/events.js';

describe('calculatePoints', () => {
  it.each([
    ['100', '150', '1', 50],
    ['100', '150', '1.08', 54],
    ['100', '100', '1', 0],
    ['100', '40', '1', 0],
    ['10', '22.7', '1', 12],
    ['0.1', '0.3', '10', 2],
    ['100', '101', '1', 1],
    ['100', '100.99', '1', 0],
  ])('stake %s win %s rate %s -> %i', (stake, win, rate, expected) => {
    expect(calculatePoints(stake, win, rate)).toBe(expected);
  });
});

describe('betSettledSchema', () => {
  const base = { betId: 'b1', playerId: 'p1', currency: 'USD', stake: 10, winAmount: 12.7, settledAt: '2026-12-09T10:00:00Z' };

  it('normalizes JSON numbers to exact decimal strings', () => {
    const e = betSettledSchema.parse(base);
    expect(e.stake).toBe('10');
    expect(e.winAmount).toBe('12.7');
    expect(e.settledAt).toBe('2026-12-09T10:00:00Z');
  });

  it('keeps the exact decimal text of JSON numbers', () => {
    const raw = '{"betId":"b","playerId":"p","currency":"EUR","stake":123456789012.12345678,"winAmount":12.70,"settledAt":"2026-12-09T10:00:00.123456+03:00"}';
    const e = betSettledSchema.parse(parseEventJson(raw));
    expect(e.stake).toBe('123456789012.12345678');
    expect(e.winAmount).toBe('12.70');
    expect(e.settledAt).toBe('2026-12-09T10:00:00.123456+03:00');
  });

  it('keeps numeric ids as numbers, so they fail validation instead of aliasing string ids', () => {
    const parsed = parseEventJson('{"betId":17,"stake":1.10}') as { betId: unknown; stake: unknown };
    expect(parsed).toEqual({ betId: 17, stake: '1.10' });
  });

  it.each([
    ['exponent notation', { stake: '1e3' }],
    ['above 10^12', { winAmount: '1000000000000' }],
    ['zero stake', { stake: 0 }],
    ['negative win', { winAmount: -1 }],
    ['too many decimals', { stake: '1.123456789' }],
    ['lowercase currency', { currency: 'usd' }],
    ['no timezone', { settledAt: '2026-12-09T10:00:00' }],
    ['empty player', { playerId: ' ' }],
    ['padded bet id', { betId: ' b1' }],
    ['numeric bet id', { betId: 17 }],
    ['cyrillic player id', { playerId: 'игрок' }],
    ['replacement character in bet id', { betId: 'b\uFFFD' }],
    ['control character in bet id', { betId: 'b\u0000' }],
    ['year 0000', { settledAt: '0000-01-01T12:00:00Z' }],
    ['nanoseconds', { settledAt: '2026-12-09T10:00:00.1234567Z' }],
  ])('rejects %s', (_name, patch) => {
    expect(betSettledSchema.safeParse({ ...base, ...patch }).success).toBe(false);
  });
});
