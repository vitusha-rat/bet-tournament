import { Module } from '@nestjs/common';
import { GameCoreModule } from '../game/game-core.module.js';
import { TournamentsModule } from '../tournaments/tournaments.module.js';
import { DemoAuthGuard } from './demo-auth.guard.js';
import { DemoController } from './demo.controller.js';
import { DemoService } from './demo.service.js';
import { PriceController } from './price.controller.js';

@Module({
  imports: [GameCoreModule, TournamentsModule],
  controllers: [DemoController, PriceController],
  providers: [DemoService, DemoAuthGuard],
})
export class DemoModule {}
