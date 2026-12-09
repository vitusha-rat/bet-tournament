import { Module } from '@nestjs/common';
import { GameCoreModule } from '../game/game-core.module.js';
import { TournamentsModule } from '../tournaments/tournaments.module.js';
import { DemoAuthGuard } from './demo-auth.guard.js';
import { DemoController } from './demo.controller.js';
import { DemoService } from './demo.service.js';
import { PriceHistory } from './price-history.js';

@Module({
  imports: [GameCoreModule, TournamentsModule],
  controllers: [DemoController],
  providers: [DemoService, DemoAuthGuard, PriceHistory],
})
export class DemoModule {}
