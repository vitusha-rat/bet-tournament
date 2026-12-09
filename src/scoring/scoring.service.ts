import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DB, type Db } from '../db/db.module.js';
import { CATALOG_LOCK_KEY } from '../tournaments/catalog-lock.js';
import type { BetRollback, BetSettled } from './events.js';
import { calculatePoints } from './points.js';

export type RejectReason = 'unknown_currency' | 'settled_conflict' | 'settled_after_rollback' | 'settled_in_future';

export type Outcome =
  | { kind: 'applied'; points: number; tournaments: number }
  | { kind: 'rolled_back'; tournaments: number }
  | { kind: 'tombstoned' }
  | { kind: 'duplicate' }
  | { kind: 'rejected'; reason: RejectReason };

/** Thrown when the event cannot be processed yet; the message is returned to the queue with a delay. */
export class RetryLaterError extends Error {}

/** Thrown when stored data contradicts an invariant; the transaction is rolled back. */
export class InvariantError extends Error {}

const MAX_CLOCK_SKEW_SECONDS = 60;

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

interface StoredBet extends Record<string, unknown> {
  status: 'settled' | 'rolled_back';
  same_payload: boolean;
  is_tombstone: boolean;
}

@Injectable()
export class ScoringService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  settle(event: BetSettled): Promise<Outcome> {
    return this.db.transaction(async (tx) => {
      const existing = await this.classifyExisting(tx, event);
      if (existing) return existing;

      const rate = this.config.RATES_TO_USD.get(event.currency);
      if (!rate) return { kind: 'rejected', reason: 'unknown_currency' };

      // Shared side of the catalog lock: tournament create/extend waits for in-flight accruals and vice versa.
      await tx.execute(sql`SELECT pg_advisory_xact_lock_shared(${CATALOG_LOCK_KEY})`);
      const { rows: clock } = await tx.execute<{ ahead_seconds: number }>(
        sql`SELECT extract(epoch FROM (${event.settledAt}::timestamptz - clock_timestamp()))::float8 AS ahead_seconds`,
      );
      const ahead = clock[0]!.ahead_seconds;
      if (ahead > MAX_CLOCK_SKEW_SECONDS) return { kind: 'rejected', reason: 'settled_in_future' };
      if (ahead > 0) throw new RetryLaterError(`settledAt is ${ahead.toFixed(1)}s ahead of the database clock`);

      const points = calculatePoints(event.stake, event.winAmount, rate);
      const inserted = await tx.execute(sql`
        INSERT INTO bets (bet_id, status, player_id, currency, stake, win_amount, rate_to_usd, points, settled_at)
        VALUES (${event.betId}, 'settled', ${event.playerId}, ${event.currency}, ${event.stake}, ${event.winAmount},
                ${rate}, ${points}, ${event.settledAt}::timestamptz)
        ON CONFLICT (bet_id) DO NOTHING
        RETURNING bet_id`);
      if (inserted.rowCount === 0) {
        // A concurrent transaction stored this betId first; it is committed and visible to the next statement.
        const raced = await this.classifyExisting(tx, event);
        if (!raced) throw new InvariantError(`bet ${event.betId} conflicted but is not visible`);
        return raced;
      }
      if (points === 0) return { kind: 'applied', points, tournaments: 0 };

      const { rows: active } = await tx.execute<{ id: string }>(sql`
        SELECT id FROM tournaments
        WHERE starts_at <= ${event.settledAt}::timestamptz AND ends_at > ${event.settledAt}::timestamptz
        ORDER BY id`);
      for (const { id } of active) {
        await tx.execute(sql`
          INSERT INTO tournament_scores (tournament_id, player_id, points, reached_at)
          VALUES (${id}, ${event.playerId}, ${points}, ${event.settledAt}::timestamptz)
          ON CONFLICT (tournament_id, player_id) DO UPDATE
          SET points = tournament_scores.points + EXCLUDED.points,
              reached_at = greatest(tournament_scores.reached_at, EXCLUDED.reached_at)`);
        await tx.execute(sql`
          INSERT INTO bet_awards (bet_id, tournament_id, player_id, points, settled_at)
          VALUES (${event.betId}, ${id}, ${event.playerId}, ${points}, ${event.settledAt}::timestamptz)`);
      }
      return { kind: 'applied', points, tournaments: active.length };
    });
  }

  rollback(event: BetRollback): Promise<Outcome> {
    return this.db.transaction(async (tx) => {
      const tombstone = await tx.execute(sql`
        INSERT INTO bets (bet_id, status, rolled_back_at) VALUES (${event.betId}, 'rolled_back', clock_timestamp())
        ON CONFLICT (bet_id) DO NOTHING
        RETURNING bet_id`);
      if (tombstone.rowCount === 1) return { kind: 'tombstoned' };

      const { rows: flipped } = await tx.execute<{ player_id: string }>(sql`
        UPDATE bets SET status = 'rolled_back', rolled_back_at = clock_timestamp()
        WHERE bet_id = ${event.betId} AND status = 'settled'
        RETURNING player_id`);
      if (flipped.length === 0) return { kind: 'duplicate' };
      const playerId = flipped[0]!.player_id;

      const { rows: awards } = await tx.execute<{ tournament_id: string; points: string; settled_at: string }>(sql`
        SELECT tournament_id, points, settled_at FROM bet_awards WHERE bet_id = ${event.betId} ORDER BY tournament_id`);
      for (const award of awards) {
        await this.revokeAward(tx, event.betId, playerId, award.tournament_id, Number(award.points), award.settled_at);
      }
      return { kind: 'rolled_back', tournaments: awards.length };
    });
  }

  private async classifyExisting(tx: Tx, event: BetSettled): Promise<Outcome | null> {
    const { rows } = await tx.execute<StoredBet>(sql`
      SELECT status,
             player_id IS NULL AS is_tombstone,
             coalesce(player_id = ${event.playerId} AND currency = ${event.currency}
                      AND stake = ${event.stake}::numeric AND win_amount = ${event.winAmount}::numeric
                      AND settled_at = ${event.settledAt}::timestamptz, false) AS same_payload
      FROM bets WHERE bet_id = ${event.betId}`);
    const stored = rows[0];
    if (!stored) return null;
    if (stored.same_payload) return { kind: 'duplicate' };
    if (stored.is_tombstone) return { kind: 'rejected', reason: 'settled_after_rollback' };
    return { kind: 'rejected', reason: 'settled_conflict' };
  }

  /**
   * Locks the score row first, so every following statement sees all committed awards of this player
   * (a single UPDATE with a subquery would mix a fresh row version with a stale snapshot).
   */
  private async revokeAward(tx: Tx, betId: string, playerId: string, tournamentId: string, points: number, settledAt: string) {
    const { rows } = await tx.execute<{ points: string; reached_at: string; is_latest: boolean }>(sql`
      SELECT points, reached_at, reached_at = ${settledAt}::timestamptz AS is_latest
      FROM tournament_scores WHERE tournament_id = ${tournamentId} AND player_id = ${playerId}
      FOR UPDATE`);
    const score = rows[0];
    const remaining = score ? Number(score.points) - points : -1;
    if (!score || remaining < 0) throw new InvariantError(`score of ${playerId} in ${tournamentId} is below award ${betId}`);

    await tx.execute(sql`DELETE FROM bet_awards WHERE bet_id = ${betId} AND tournament_id = ${tournamentId}`);
    if (remaining === 0) {
      await tx.execute(sql`DELETE FROM tournament_scores WHERE tournament_id = ${tournamentId} AND player_id = ${playerId}`);
      return;
    }
    const reachedAt = score.is_latest
      ? sql`(SELECT settled_at FROM bet_awards WHERE tournament_id = ${tournamentId} AND player_id = ${playerId}
             ORDER BY settled_at DESC NULLS LAST LIMIT 1)`
      : sql`reached_at`;
    await tx.execute(sql`
      UPDATE tournament_scores SET points = ${remaining}, reached_at = ${reachedAt}
      WHERE tournament_id = ${tournamentId} AND player_id = ${playerId}`);
  }
}
