import { Inject, Injectable, Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { DB, type Db } from '../db/db.module.js';
import { RabbitService } from '../rabbit/rabbit.service.js';
import { RoutingKey } from '../rabbit/topology.js';
import { isoUtc } from '../common/time.js';

const BATCH_ROUNDS = 20;
const BATCH_ROLLBACKS = 100;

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
 * Publishes the events of finished rounds and the rollbacks requested from the demo API, and marks each published
 * only after every message is confirmed.
 * Payloads are rebuilt from stored data, so a repeated batch is byte-identical and the scorer drops it by betId.
 */
@Injectable()
export class OutboxService {
  private readonly logger = new Logger(OutboxService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly rabbit: RabbitService,
  ) {}

  /** Returns how many rounds and single-bet rollbacks were published. */
  async publishPending(): Promise<number> {
    return (await this.publishRounds()) + (await this.publishRollbacks());
  }

  private async publishRounds(): Promise<number> {
    const { rows: rounds } = await this.db.execute<FinishedRound>(sql`
      SELECT id, status, ${isoUtc(sql`closes_at`)} AS closes_at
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

  private async publishRollbacks(): Promise<number> {
    const { rows } = await this.db.execute<{ bet_id: string }>(sql`
      SELECT bet_id FROM game.bets
      WHERE rolled_back_at IS NOT NULL AND rollback_published_at IS NULL
      ORDER BY rolled_back_at, bet_id
      LIMIT ${BATCH_ROLLBACKS}`);
    if (rows.length === 0) return 0;

    await Promise.all(rows.map((bet) => this.rabbit.publish(RoutingKey.Rollback, { betId: bet.bet_id })));
    await this.db.execute(sql`
      UPDATE game.bets SET rollback_published_at = clock_timestamp()
      WHERE bet_id IN (${sql.join(rows.map((bet) => sql`${bet.bet_id}`), sql`, `)}) AND rollback_published_at IS NULL`);
    this.logger.log(`Published ${rows.length} bet.rollback events`);
    return rows.length;
  }
}
