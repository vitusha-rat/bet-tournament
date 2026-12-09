import { PriceTape } from '../../src/game/price-tape.js';

const T = Date.parse('2026-12-09T12:00:00.000Z');

describe('PriceTape', () => {
  it('gives the last trade at or before the moment, within the age limit', () => {
    const tape = new PriceTape();
    tape.add('100.00', T - 3_000);
    tape.add('101.00', T - 1_000);
    tape.add('105.00', T + 500);
    expect(tape.priceAt(T, 5_000)).toBe('101.00');
    expect(tape.priceAt(T - 2_000, 5_000)).toBe('100.00');
    expect(tape.priceAt(T, 500)).toBeNull();
    expect(tape.priceAt(T - 4_000, 5_000)).toBeNull();
  });

  it('builds 10-second candles that open at the previous close', () => {
    const tape = new PriceTape();
    tape.add('100.00', T + 1_000);
    tape.add('103.00', T + 2_000);
    tape.add('99.50', T + 3_000);
    tape.add('101.00', T + 25_000);
    expect(tape.candles()).toEqual([
      { at: '2026-12-09T12:00:00.000Z', open: '100.00', high: '103.00', low: '99.50', close: '99.50' },
      { at: '2026-12-09T12:00:20.000Z', open: '99.50', high: '101.00', low: '99.50', close: '101.00' },
    ]);
  });
});
