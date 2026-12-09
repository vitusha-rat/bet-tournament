import { Logger } from '@nestjs/common';

/** BTC-USD spot price as a decimal string; rejects when no source answers. */
export interface PriceFeed {
  current(): Promise<string>;
}

export const PRICE_FEED = Symbol('PRICE_FEED');

const TIMEOUT_MS = 3_000;
const DECIMAL = /^\d{1,12}(\.\d{1,8})?$/;

type Source = { name: string; url: string; pick: (body: unknown) => unknown };

const SOURCES: Source[] = [
  // {"data":{"amount":"48643.495","base":"BTC","currency":"USD"}}
  { name: 'coinbase', url: 'https://api.coinbase.com/v2/prices/BTC-USD/spot', pick: (b) => (b as { data?: { amount?: unknown } }).data?.amount },
  // {"error":[],"result":{"XXBTZUSD":{"c":["48625.70000","0.00102803"],...}}}; c[0] is the last trade price
  {
    name: 'kraken',
    url: 'https://api.kraken.com/0/public/Ticker?pair=XBTUSD',
    pick: (b) => (b as { result?: Record<string, { c?: unknown[] }> }).result?.XXBTZUSD?.c?.[0],
  },
];

export class PublicPriceFeed implements PriceFeed {
  private readonly logger = new Logger(PublicPriceFeed.name);

  async current(): Promise<string> {
    for (const source of SOURCES) {
      try {
        const res = await fetch(source.url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const value = source.pick(await res.json());
        if (typeof value === 'string' && DECIMAL.test(value) && Number(value) > 0) return value;
        throw new Error('unexpected response shape');
      } catch (error) {
        this.logger.warn(`${source.name} price failed: ${(error as Error).message}`);
      }
    }
    throw new Error('BTC price is unavailable');
  }
}
