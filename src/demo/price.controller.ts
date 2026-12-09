import { Controller, HttpException, HttpStatus, Inject, Req, ServiceUnavailableException, Sse, type MessageEvent } from '@nestjs/common';
import type { Request } from 'express';
import { finalize, interval, map, share, takeUntil, timer, type Observable } from 'rxjs';
import { SkipRateLimit } from '../common/rate-limit.js';
import { PRICE_FEED, type PriceFeed } from '../game/price-feed.js';

const PUSH_MS = 500;
const MAX_VIEWERS = 500;
const MAX_VIEWERS_PER_IP = 5;
const STREAM_LIFETIME_MS = 10 * 60_000;

/**
 * Public: the BTC price is not personal, and EventSource cannot send the Telegram auth header.
 * Request rate limits do not fit a long-lived stream, so it is limited by open connections instead.
 */
@SkipRateLimit()
@Controller('demo/price')
export class PriceController {
  private viewers = 0;
  private readonly viewersByIp = new Map<string, number>();
  private readonly ticks: Observable<MessageEvent>;

  constructor(@Inject(PRICE_FEED) prices: PriceFeed) {
    this.ticks = interval(PUSH_MS).pipe(
      map(() => ({ data: prices.quote() ?? {} })),
      share(),
    );
  }

  /** One timer for all viewers. A stream ends after STREAM_LIFETIME_MS and EventSource reconnects, so dead clients do not pile up. */
  @Sse('stream')
  stream(@Req() req: Request): Observable<MessageEvent> {
    const ip = req.ip ?? 'unknown';
    const fromIp = this.viewersByIp.get(ip) ?? 0;
    if (fromIp >= MAX_VIEWERS_PER_IP) throw new HttpException({ message: 'Слишком много открытых вкладок' }, HttpStatus.TOO_MANY_REQUESTS);
    if (this.viewers >= MAX_VIEWERS) throw new ServiceUnavailableException({ message: 'Слишком много зрителей, попробуйте позже' });
    this.viewers++;
    this.viewersByIp.set(ip, fromIp + 1);
    return this.ticks.pipe(
      takeUntil(timer(STREAM_LIFETIME_MS)),
      finalize(() => {
        this.viewers--;
        const left = (this.viewersByIp.get(ip) ?? 1) - 1;
        if (left > 0) this.viewersByIp.set(ip, left);
        else this.viewersByIp.delete(ip);
      }),
    );
  }
}
