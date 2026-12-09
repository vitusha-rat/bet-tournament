import { Module } from '@nestjs/common';
import { TournamentsModule } from '../tournaments/tournaments.module.js';
import { GameCoreModule } from './game-core.module.js';
import { GameScheduler } from './game.scheduler.js';
import { OutboxService } from './outbox.service.js';

@Module({
  imports: [GameCoreModule, TournamentsModule],
  providers: [OutboxService, GameScheduler],
})
export class GameModule {}
