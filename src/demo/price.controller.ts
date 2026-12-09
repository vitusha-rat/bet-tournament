import { Controller, Inject, Sse, type MessageEvent } from '@nestjs/common';
import { interval, map, startWith, type Observable } from 'rxjs';
import { PRICE_FEED, type PriceFeed } from '../game/price-feed.js';

const PUSH_MS = 500;

/** Public: the BTC price is not personal, and EventSource cannot send the Telegram auth header. */
@Controller('demo/price')
export class PriceController {
  constructor(@Inject(PRICE_FEED) private readonly prices: PriceFeed) {}

  @Sse('stream')
  stream(): Observable<MessageEvent> {
    return interval(PUSH_MS).pipe(
      startWith(0),
      map(() => ({ data: this.prices.quote() ?? {} })),
    );
  }
}
