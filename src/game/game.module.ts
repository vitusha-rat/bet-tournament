import { Module } from '@nestjs/common';
import { TournamentsModule } from '../tournaments/tournaments.module.js';
import { GameScheduler } from './game.scheduler.js';
import { OutboxService } from './outbox.service.js';
import { PRICE_FEED, PublicPriceFeed } from './price-feed.js';
import { RoundsService } from './rounds.service.js';

@Module({
  imports: [TournamentsModule],
  providers: [{ provide: PRICE_FEED, useClass: PublicPriceFeed }, RoundsService, OutboxService, GameScheduler],
})
export class GameModule {}
