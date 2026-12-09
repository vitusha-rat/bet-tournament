import { Module } from '@nestjs/common';
import { CoinbasePriceFeed, PRICE_FEED } from './price-feed.js';
import { RoundsService } from './rounds.service.js';

/** What the demo API needs from the game without the scheduler, so /demo works without the game role. */
@Module({
  providers: [{ provide: PRICE_FEED, useClass: CoinbasePriceFeed }, RoundsService],
  exports: [PRICE_FEED, RoundsService],
})
export class GameCoreModule {}
