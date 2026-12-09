import { BadRequestException, Body, Controller, Get, Headers, Param, ParseUUIDPipe, Patch, Post, UseGuards } from '@nestjs/common';
import { ZodPipe } from '../common/zod-body.pipe.js';
import { LeaderboardService, type Leaderboard } from '../leaderboard/leaderboard.service.js';
import { AdminGuard } from './admin.guard.js';
import {
  createTournamentSchema,
  TournamentsService,
  updateTournamentSchema,
  type CreateTournament,
  type TournamentView,
  type UpdateTournament,
} from './tournaments.service.js';

const MAX_PLAYER_ID_LENGTH = 128;

@Controller('tournaments')
export class TournamentsController {
  constructor(
    private readonly tournaments: TournamentsService,
    private readonly leaderboard: LeaderboardService,
  ) {}

  @Get()
  list(): Promise<TournamentView[]> {
    return this.tournaments.list();
  }

  @Get(':id')
  get(@Param('id', ParseUUIDPipe) id: string): Promise<TournamentView> {
    return this.tournaments.get(id);
  }

  @Get(':id/leaderboard')
  getLeaderboard(@Param('id', ParseUUIDPipe) id: string, @Headers('x-player-id') playerId?: string): Promise<Leaderboard> {
    const me = playerId?.trim();
    if (me && me.length > MAX_PLAYER_ID_LENGTH) throw new BadRequestException(`X-Player-Id is longer than ${MAX_PLAYER_ID_LENGTH}`);
    return this.leaderboard.get(id, me || undefined);
  }

  @Post()
  @UseGuards(AdminGuard)
  create(@Body(new ZodPipe(createTournamentSchema)) body: CreateTournament): Promise<TournamentView> {
    return this.tournaments.create(body);
  }

  @Patch(':id')
  @UseGuards(AdminGuard)
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(updateTournamentSchema)) body: UpdateTournament,
  ): Promise<TournamentView> {
    return this.tournaments.update(id, body);
  }
}
