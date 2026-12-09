import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import Big from 'big.js';
import { PRICE_FEED, type PriceFeed } from '../game/price-feed.js';

const SAMPLE_EVERY_MS = 2_000;
const CANDLE_MS = 10_000;
const KEEP_MS = 5 * 60_000;

export interface PricePoint {
  value: string;
  at: string;
}

/** OHLC of one 10-second bucket; `at` is the bucket start. */
export interface Candle {
  at: string;
  open: string;
  high: string;
  low: string;
  close: string;
}

/** Samples BTC in the background, so the Mini App chart is already drawn when it opens. Lives in memory of one API instance. */
@Injectable()
export class PriceHistory implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PriceHistory.name);
  private readonly points: PricePoint[] = [];
  private timer?: NodeJS.Timeout;
  private sampling = false;
  private failing = false;

  constructor(@Inject(PRICE_FEED) private readonly feed: PriceFeed) {}

  onModuleInit(): void {
    void this.sample();
    this.timer = setInterval(() => void this.sample(), SAMPLE_EVERY_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  latest(): PricePoint | null {
    return this.points.at(-1) ?? null;
  }

  /** 10-second candles of the last five minutes, oldest first; the last one is still forming. Each opens at the previous close. */
  candles(): Candle[] {
    const out: Candle[] = [];
    for (const p of this.points) {
      const at = new Date(Math.floor(Date.parse(p.at) / CANDLE_MS) * CANDLE_MS).toISOString();
      const last = out.at(-1);
      if (last?.at === at) {
        last.high = max(last.high, p.value);
        last.low = min(last.low, p.value);
        last.close = p.value;
        continue;
      }
      const open = last?.close ?? p.value;
      out.push({ at, open, high: max(open, p.value), low: min(open, p.value), close: p.value });
    }
    return out;
  }

  private async sample(): Promise<void> {
    if (this.sampling) return;
    this.sampling = true;
    try {
      const value = new Big(await this.feed.current()).toFixed(2);
      this.points.push({ value, at: new Date().toISOString() });
      const from = Date.now() - KEEP_MS;
      while (this.points.length > 0 && Date.parse(this.points[0]!.at) < from) this.points.shift();
      if (this.failing) this.logger.log('BTC price is back');
      this.failing = false;
    } catch (error) {
      if (!this.failing) this.logger.warn(`BTC price sampling failed: ${(error as Error).message}`);
      this.failing = true;
    } finally {
      this.sampling = false;
    }
  }
}

const max = (a: string, b: string) => (new Big(a).gte(b) ? a : b);
const min = (a: string, b: string) => (new Big(a).lte(b) ? a : b);
