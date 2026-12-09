import Big from 'big.js';

const CANDLE_MS = 10_000;
const KEEP_TICKS_MS = 60_000;
const KEEP_CANDLES = 30;

export interface PriceTick {
  price: string;
  /** Local receive time, epoch ms. */
  at: number;
}

/** OHLC of one 10-second bucket; `at` is the bucket start. */
export interface Candle {
  at: string;
  open: string;
  high: string;
  low: string;
  close: string;
}

/** Recent BTC trades in memory: the last minute of ticks for the oracle and five minutes of candles for the chart. */
export class PriceTape {
  private readonly ticks: PriceTick[] = [];
  private readonly bars: Candle[] = [];

  add(price: string, at: number): void {
    const last = this.ticks.at(-1);
    const tick = { price, at: Math.max(at, last?.at ?? at) };
    this.ticks.push(tick);
    while (this.ticks[0]!.at < tick.at - KEEP_TICKS_MS) this.ticks.shift();
    this.addToCandle(tick);
  }

  latest(): PriceTick | null {
    return this.ticks.at(-1) ?? null;
  }

  /** Price at moment `at`: the last trade at or before it, if that trade is at most `maxAgeMs` older. */
  priceAt(at: number, maxAgeMs: number): string | null {
    for (let i = this.ticks.length - 1; i >= 0; i--) {
      const tick = this.ticks[i]!;
      if (tick.at <= at) return at - tick.at <= maxAgeMs ? tick.price : null;
    }
    return null;
  }

  /** Oldest first; the last one is still forming. Each opens at the previous close, so gaps do not break the chart. */
  candles(): Candle[] {
    return this.bars.map((bar) => ({ ...bar }));
  }

  private addToCandle({ price, at }: PriceTick): void {
    const start = new Date(Math.floor(at / CANDLE_MS) * CANDLE_MS).toISOString();
    const last = this.bars.at(-1);
    if (last?.at === start) {
      if (new Big(price).gt(last.high)) last.high = price;
      if (new Big(price).lt(last.low)) last.low = price;
      last.close = price;
      return;
    }
    const open = last?.close ?? price;
    const [low, high] = new Big(open).lte(price) ? [open, price] : [price, open];
    this.bars.push({ at: start, open, high, low, close: price });
    if (this.bars.length > KEEP_CANDLES) this.bars.shift();
  }
}
