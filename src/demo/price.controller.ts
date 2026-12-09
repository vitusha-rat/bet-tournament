import { Controller, Inject, ServiceUnavailableException, Sse, type MessageEvent } from '@nestjs/common';
import { finalize, interval, map, share, takeUntil, timer, type Observable } from 'rxjs';
import { PRICE_FEED, type PriceFeed } from '../game/price-feed.js';

const PUSH_MS = 500;
const MAX_VIEWERS = 500;
const STREAM_LIFETIME_MS = 10 * 60_000;

/** Public: the BTC price is not personal, and EventSource cannot send the Telegram auth header. */
@Controller('demo/price')
export class PriceController {
  private viewers = 0;
  private readonly ticks: Observable<MessageEvent>;

  constructor(@Inject(PRICE_FEED) prices: PriceFeed) {
    this.ticks = interval(PUSH_MS).pipe(
      map(() => ({ data: prices.quote() ?? {} })),
      share(),
    );
  }

  /** One timer for all viewers. A stream ends after STREAM_LIFETIME_MS and EventSource reconnects, so dead clients do not pile up. */
  @Sse('stream')
  stream(): Observable<MessageEvent> {
    if (this.viewers >= MAX_VIEWERS) throw new ServiceUnavailableException({ message: 'Слишком много зрителей, попробуйте позже' });
    this.viewers++;
    return this.ticks.pipe(
      takeUntil(timer(STREAM_LIFETIME_MS)),
      finalize(() => this.viewers--),
    );
  }
}
