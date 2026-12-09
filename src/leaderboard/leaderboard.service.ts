import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { DB, type Db } from '../db/db.module.js';

export const TOP_SIZE = 100;

/** Points are a bigint sum and can exceed 2^53, so they travel as decimal strings. */
export interface LeaderboardEntry {
  rank: number;
  playerId: string;
  points: string;
}

export interface Leaderboard {
  tournamentId: string;
  top: LeaderboardEntry[];
  me: { playerId: string; points: string; rank: number | null } | null;
}

/** Order: more points first, then whoever reached the score earlier (event time), then playerId. */
@Injectable()
export class LeaderboardService {
  constructor(@Inject(DB) private readonly db: Db) {}

  /** Top and the player's position come from one snapshot, so they never contradict each other. */
  get(tournamentId: string, playerId?: string): Promise<Leaderboard> {
    return this.db.transaction(
      async (tx) => {
        const { rows: found } = await tx.execute(sql`SELECT 1 FROM tournaments WHERE id = ${tournamentId}`);
        if (found.length === 0) throw new NotFoundException('Tournament not found');

        const { rows } = await tx.execute<{ player_id: string; points: string }>(sql`
          SELECT player_id, points FROM tournament_scores
          WHERE tournament_id = ${tournamentId}
          ORDER BY points DESC NULLS LAST, reached_at, player_id
          LIMIT ${TOP_SIZE}`);
        const top = rows.map((r, i) => ({ rank: i + 1, playerId: r.player_id, points: r.points }));
        if (!playerId) return { tournamentId, top, me: null };

        const inTop = top.find((e) => e.playerId === playerId);
        if (inTop) return { tournamentId, top, me: { ...inTop } };

        // Two disjoint index ranges: strictly more points, and equal points but ahead on (reached_at, player_id).
        const { rows: mine } = await tx.execute<{ points: string; rank: string }>(sql`
          SELECT m.points,
                 1 + (SELECT count(*) FROM tournament_scores s
                      WHERE s.tournament_id = m.tournament_id AND s.points > m.points)
                   + (SELECT count(*) FROM tournament_scores s
                      WHERE s.tournament_id = m.tournament_id AND s.points = m.points
                        AND (s.reached_at, s.player_id) < (m.reached_at, m.player_id)) AS rank
          FROM tournament_scores m
          WHERE m.tournament_id = ${tournamentId} AND m.player_id = ${playerId}`);
        const me = mine[0];
        return {
          tournamentId,
          top,
          me: me ? { playerId, points: me.points, rank: Number(me.rank) } : { playerId, points: '0', rank: null },
        };
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
  }
}
