import { Module } from '@nestjs/common';
import { LeaderboardService } from '../leaderboard/leaderboard.service.js';
import { AdminGuard } from './admin.guard.js';
import { TournamentsController } from './tournaments.controller.js';
import { TournamentsService } from './tournaments.service.js';

@Module({
  controllers: [TournamentsController],
  providers: [TournamentsService, LeaderboardService, AdminGuard],
  exports: [TournamentsService, LeaderboardService],
})
export class TournamentsModule {}
