import { Module } from '@nestjs/common';
import { PRICE_FEED, PublicPriceFeed } from '../game/price-feed.js';
import { RoundsService } from '../game/rounds.service.js';
import { TournamentsModule } from '../tournaments/tournaments.module.js';
import { DemoAuthGuard } from './demo-auth.guard.js';
import { DemoController } from './demo.controller.js';
import { DemoService } from './demo.service.js';

@Module({
  imports: [TournamentsModule],
  controllers: [DemoController],
  providers: [{ provide: PRICE_FEED, useClass: PublicPriceFeed }, RoundsService, DemoService, DemoAuthGuard],
})
export class DemoModule {}
