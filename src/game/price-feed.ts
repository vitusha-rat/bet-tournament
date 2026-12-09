import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import Big from 'big.js';
import { PriceTape, type Candle } from './price-tape.js';

export interface PriceQuote {
  value: string;
  at: string;
  /** False when no trade arrived for PRICE_MAX_AGE_MS: bets pause and rounds cannot be fixed. */
  fresh: boolean;
}

/** The game's price oracle for BTC-USD. */
export interface PriceFeed {
  /** Price at moment `at` (epoch ms) or null if the feed had nothing fresh then. */
  priceAt(at: number): string | null;
  quote(): PriceQuote | null;
  candles(): Candle[];
}

export const PRICE_FEED = Symbol('PRICE_FEED');
export const PRICE_MAX_AGE_MS = 5_000;

const WS_URL = 'wss://ws-feed.exchange.coinbase.com';
const PRODUCT = 'BTC-USD';
const SILENCE_RECONNECT_MS = 10_000;
const REST_AFTER_MS = 2_000;
const WATCH_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;
const REST_TIMEOUT_MS = 3_000;
const DECIMAL = /^\d{1,12}(\.\d{1,8})?$/;

type Source = { name: string; url: string; pick: (body: unknown) => unknown };

const REST_SOURCES: Source[] = [
  // {"data":{"amount":"48643.495","base":"BTC","currency":"USD"}}
  { name: 'coinbase', url: 'https://api.coinbase.com/v2/prices/BTC-USD/spot', pick: (b) => (b as { data?: { amount?: unknown } }).data?.amount },
  // {"error":[],"result":{"XXBTZUSD":{"c":["48625.70000","0.00102803"],...}}}; c[0] is the last trade price
  {
    name: 'kraken',
    url: 'https://api.kraken.com/0/public/Ticker?pair=XBTUSD',
    pick: (b) => (b as { result?: Record<string, { c?: unknown[] }> }).result?.XXBTZUSD?.c?.[0],
  },
];

const isPrice = (value: unknown): value is string => typeof value === 'string' && DECIMAL.test(value) && Number(value) > 0;

/**
 * One Coinbase Exchange WebSocket per process (`ticker` channel, every trade). While it is silent for REST_AFTER_MS,
 * the REST spot price of Coinbase, then Kraken, is polled into the same tape; after SILENCE_RECONNECT_MS the socket is reopened.
 */
@Injectable()
export class CoinbasePriceFeed implements PriceFeed, OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(CoinbasePriceFeed.name);
  private readonly tape = new PriceTape();
  private socket?: WebSocket;
  private lastMessageAt = 0;
  private attempt = 0;
  private reconnectTimer?: NodeJS.Timeout;
  private watchTimer?: NodeJS.Timeout;
  private polling = false;
  private wasFresh = true;
  private stopped = false;

  onModuleInit(): void {
    this.connect();
    this.watchTimer = setInterval(() => this.watch(), WATCH_MS);
    this.watchTimer.unref();
  }

  onModuleDestroy(): void {
    this.stopped = true;
    clearInterval(this.watchTimer);
    clearTimeout(this.reconnectTimer);
    this.socket?.close();
  }

  priceAt(at: number): string | null {
    return this.tape.priceAt(at, PRICE_MAX_AGE_MS);
  }

  quote(): PriceQuote | null {
    const tick = this.tape.latest();
    if (!tick) return null;
    return { value: tick.price, at: new Date(tick.at).toISOString(), fresh: Date.now() - tick.at <= PRICE_MAX_AGE_MS };
  }

  candles(): Candle[] {
    return this.tape.candles();
  }

  private connect(): void {
    const socket = new WebSocket(WS_URL);
    this.socket = socket;
    this.lastMessageAt = Date.now();
    socket.addEventListener('open', () => {
      socket.send(JSON.stringify({ type: 'subscribe', product_ids: [PRODUCT], channels: ['ticker'] }));
    });
    socket.addEventListener('message', (event) => this.onMessage(event.data));
    // 'error' is always followed by 'close'.
    socket.addEventListener('close', () => this.reconnectLater(socket));
  }

  private onMessage(data: unknown): void {
    this.lastMessageAt = Date.now();
    let message: { type?: unknown; product_id?: unknown; price?: unknown; message?: unknown };
    try {
      message = JSON.parse(String(data)) as typeof message;
    } catch {
      return;
    }
    if (message.type === 'error') this.logger.warn(`Coinbase: ${String(message.message)}`);
    if (message.type !== 'ticker' || message.product_id !== PRODUCT || !isPrice(message.price)) return;
    this.attempt = 0;
    this.record(message.price);
  }

  private reconnectLater(socket: WebSocket): void {
    if (this.stopped || socket !== this.socket) return;
    const delay = Math.min(1_000 * 2 ** this.attempt, MAX_BACKOFF_MS);
    this.attempt++;
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
    this.reconnectTimer.unref();
  }

  private watch(): void {
    const now = Date.now();
    const socket = this.socket;
    if (socket && socket.readyState !== WebSocket.CLOSED && now - this.lastMessageAt > SILENCE_RECONNECT_MS) {
      this.logger.warn('Coinbase WebSocket is silent, reconnecting');
      // A half-open socket may never fire 'close', so the new one does not wait for it; the old one's late 'close' is ignored.
      this.connect();
      socket.close();
    }
    if (now - (this.tape.latest()?.at ?? 0) >= REST_AFTER_MS) void this.poll();

    const fresh = this.quote()?.fresh === true;
    if (fresh !== this.wasFresh) {
      if (fresh) this.logger.log('BTC price is back');
      else this.logger.warn('BTC price is stale: bets are paused');
      this.wasFresh = fresh;
    }
  }

  private async poll(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      for (const source of REST_SOURCES) {
        try {
          const res = await fetch(source.url, { signal: AbortSignal.timeout(REST_TIMEOUT_MS) });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const value = source.pick(await res.json());
          if (!isPrice(value)) throw new Error('unexpected response shape');
          this.record(value);
          return;
        } catch (error) {
          if (this.wasFresh) this.logger.warn(`${source.name} price failed: ${(error as Error).message}`);
        }
      }
    } finally {
      this.polling = false;
    }
  }

  private record(price: string): void {
    this.tape.add(new Big(price).toFixed(2), Date.now());
  }
}
