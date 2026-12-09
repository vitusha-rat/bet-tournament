import { Inject, Injectable, Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { DB, type Db } from '../db/db.module.js';
import { RabbitService } from '../rabbit/rabbit.service.js';
import { RoutingKey } from '../rabbit/topology.js';
import { iso } from './rounds.service.js';

const BATCH_ROUNDS = 20;

interface FinishedRound extends Record<string, unknown> {
  id: string;
  status: 'resolved' | 'cancelled';
  closes_at: string;
}

interface StoredBet extends Record<string, unknown> {
  bet_id: string;
  player_id: string;
  stake: string;
  win_amount: string | null;
}

/**
 * Publishes the events of finished rounds and marks a round published only after every message is confirmed.
 * Payloads are rebuilt from stored data, so a repeated batch is byte-identical and the scorer drops it by betId.
 */
@Injectable()
export class OutboxService {
  private readonly logger = new Logger(OutboxService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly rabbit: RabbitService,
  ) {}

  /** Returns how many rounds were published. */
  async publishPending(): Promise<number> {
    const { rows: rounds } = await this.db.execute<FinishedRound>(sql`
      SELECT id, status, ${iso(sql`closes_at`)} AS closes_at
      FROM game.rounds
      WHERE status IN ('resolved', 'cancelled') AND published_at IS NULL
      ORDER BY closes_at, id
      LIMIT ${BATCH_ROUNDS}`);

    for (const round of rounds) {
      const { rows: bets } = await this.db.execute<StoredBet>(
        sql`SELECT bet_id, player_id, stake, win_amount FROM game.bets WHERE round_id = ${round.id} ORDER BY bet_id`,
      );
      await Promise.all(
        bets.map((bet) =>
          round.status === 'resolved'
            ? this.rabbit.publish(RoutingKey.Settled, {
                betId: bet.bet_id,
                playerId: bet.player_id,
                currency: 'USD',
                stake: bet.stake,
                winAmount: bet.win_amount ?? '0.00',
                settledAt: round.closes_at,
              })
            : this.rabbit.publish(RoutingKey.Rollback, { betId: bet.bet_id }),
        ),
      );
      await this.db.execute(sql`UPDATE game.rounds SET published_at = clock_timestamp() WHERE id = ${round.id} AND published_at IS NULL`);
      this.logger.log(`Round ${round.id} published: ${bets.length} ${round.status === 'resolved' ? 'settled' : 'rollback'} events`);
    }
    return rounds.length;
  }
}
