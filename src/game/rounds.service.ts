import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { sql, type SQL } from 'drizzle-orm';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DB, type Db } from '../db/db.module.js';
import { botBets } from './bots.js';
import { resolveRound, type CancelReason, type Side } from './payout.js';
import { PRICE_FEED, type PriceFeed } from './price-feed.js';

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

export const TICK_LOCK_KEY = 7_340_101;
export const PRICE_GRACE_SECONDS = 15;
export const MAX_BETS_PER_ROUND = 5;

/** timestamptz as ISO-8601 in UTC, independent of the session time zone. */
export const iso = (column: SQL) => sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

export class RoundClosedError extends Error {}
export class BetLimitError extends Error {}

export interface PlacedBet {
  betId: string;
  roundId: number;
  side: Side;
  stake: string;
  createdAt: string;
}

interface DueRound extends Record<string, unknown> {
  id: string;
  status: 'open' | 'locked';
  lock_price: string | null;
  lock_expired: boolean;
  close_expired: boolean;
}

/** Round lifecycle: open (bets) -> locked (lock price fixed) -> resolved | cancelled. */
@Injectable()
export class RoundsService {
  private readonly logger = new Logger(RoundsService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(PRICE_FEED) private readonly prices: PriceFeed,
  ) {}

  /**
   * Bets go to the latest started round. The round is chosen first, its row is locked, and only then is it checked
   * as a separate statement (a fresh snapshot), so a bet that waited for the lock cannot slip in after locks_at.
   */
  placeBet(playerId: string, side: Side, stake: string, expectedRoundId?: number): Promise<PlacedBet> {
    return this.db.transaction(async (tx) => {
      const { rows: latest } = await tx.execute<{ id: string }>(
        sql`SELECT id FROM game.rounds WHERE opens_at <= clock_timestamp() ORDER BY opens_at DESC LIMIT 1`,
      );
      const roundId = latest[0]?.id;
      if (!roundId || (expectedRoundId !== undefined && Number(roundId) !== expectedRoundId)) throw new RoundClosedError();

      await tx.execute(sql`SELECT id FROM game.rounds WHERE id = ${roundId} FOR UPDATE`);
      const { rows: state } = await tx.execute<{ accepting: boolean; own_bets: string }>(sql`
        SELECT r.status = 'open' AND clock_timestamp() < r.locks_at AS accepting,
               (SELECT count(*) FROM game.bets WHERE round_id = r.id AND player_id = ${playerId})::text AS own_bets
        FROM game.rounds r WHERE r.id = ${roundId}`);
      if (!state[0]?.accepting) throw new RoundClosedError();
      if (Number(state[0].own_bets) >= MAX_BETS_PER_ROUND) throw new BetLimitError();

      const betId = `g${roundId}-${randomUUID()}`;
      const { rows: inserted } = await tx.execute<{ created_at: string }>(sql`
        INSERT INTO game.bets (bet_id, round_id, player_id, side, stake)
        VALUES (${betId}, ${roundId}, ${playerId}, ${side}, ${stake})
        RETURNING ${iso(sql`created_at`)} AS created_at`);
      return { betId, roundId: Number(roundId), side, stake, createdAt: inserted[0]!.created_at };
    });
  }

  /**
   * One scheduler step. The price is fetched before the transaction (only if some round is due within the grace
   * period), so the advisory lock and row locks are never held across the network call.
   */
  async tick(): Promise<void> {
    const { rows: due } = await this.db.execute<{ id: string; in_grace: boolean }>(this.dueRoundsQuery());
    let price: string | null = null;
    if (due.some((r) => r.in_grace)) {
      price = await this.prices.current().catch((error: Error) => {
        this.logger.warn(error.message);
        return null;
      });
    }

    await this.db.transaction(async (tx) => {
      const { rows } = await tx.execute<{ locked: boolean }>(sql`SELECT pg_try_advisory_xact_lock(${TICK_LOCK_KEY}) AS locked`);
      if (!rows[0]!.locked) return;
      await this.openCurrentRound(tx);
      for (const { id } of due) await this.advance(tx, id, price);
    });
  }

  private dueRoundsQuery(): SQL {
    const grace = sql`make_interval(secs => ${PRICE_GRACE_SECONDS})`;
    return sql`
      SELECT id,
             CASE WHEN status = 'open' THEN clock_timestamp() <= locks_at + ${grace}
                  ELSE clock_timestamp() <= closes_at + ${grace} END AS in_grace
      FROM game.rounds
      WHERE (status = 'open' AND locks_at <= clock_timestamp()) OR (status = 'locked' AND closes_at <= clock_timestamp())
      ORDER BY id`;
  }

  private async openCurrentRound(tx: Tx): Promise<void> {
    const r = this.config.GAME_ROUND_SECONDS;
    const { rows } = await tx.execute<{ id: string }>(sql`
      INSERT INTO game.rounds (id, opens_at, locks_at, closes_at, status)
      SELECT slot, to_timestamp(slot * ${r}), to_timestamp((slot + 1) * ${r}), to_timestamp((slot + 2) * ${r}), 'open'
      FROM (SELECT floor(extract(epoch FROM clock_timestamp()) / ${r})::bigint AS slot) s
      ON CONFLICT (id) DO NOTHING
      RETURNING id`);
    const created = rows[0];
    if (!created) return;

    const roundId = Number(created.id);
    for (const bot of botBets(roundId, this.config.GAME_BOTS_MIN, this.config.GAME_BOTS_MAX)) {
      await tx.execute(sql`
        INSERT INTO game.bets (bet_id, round_id, player_id, side, stake, is_bot)
        VALUES (${bot.betId}, ${roundId}, ${bot.playerId}, ${bot.side}, ${bot.stake}, true)
        ON CONFLICT (bet_id) DO NOTHING`);
    }
    this.logger.log(`Round ${roundId} opened`);
  }

  /** At most one transition per round per tick; the row lock is the same one placeBet takes. */
  private async advance(tx: Tx, roundId: string, price: string | null): Promise<void> {
    const grace = sql`make_interval(secs => ${PRICE_GRACE_SECONDS})`;
    const { rows } = await tx.execute<DueRound>(sql`
      SELECT id, status, lock_price,
             clock_timestamp() > locks_at + ${grace} AS lock_expired,
             clock_timestamp() > closes_at + ${grace} AS close_expired
      FROM game.rounds
      WHERE id = ${roundId}
        AND ((status = 'open' AND locks_at <= clock_timestamp()) OR (status = 'locked' AND closes_at <= clock_timestamp()))
      FOR UPDATE`);
    const round = rows[0];
    if (!round) return;

    if (round.status === 'open') {
      if (round.lock_expired) return this.cancel(tx, roundId, 'price_unavailable');
      if (price === null) return;
      await tx.execute(sql`UPDATE game.rounds SET status = 'locked', lock_price = ${price} WHERE id = ${roundId}`);
      this.logger.log(`Round ${roundId} locked at ${price}`);
      return;
    }

    if (round.close_expired) return this.cancel(tx, roundId, 'price_unavailable');
    if (price === null) return;
    const { rows: bets } = await tx.execute<{ bet_id: string; side: Side; stake: string }>(
      sql`SELECT bet_id, side, stake FROM game.bets WHERE round_id = ${roundId} ORDER BY bet_id`,
    );
    const outcome = resolveRound(
      bets.map((b) => ({ betId: b.bet_id, side: b.side, stake: b.stake })),
      round.lock_price!,
      price,
      this.config.GAME_FEE,
    );
    if (outcome.kind === 'cancelled') return this.cancel(tx, roundId, outcome.reason, price);

    const values = sql.join(
      [...outcome.payouts].map(([betId, win]) => sql`(${betId}, ${win}::numeric)`),
      sql`, `,
    );
    await tx.execute(sql`
      UPDATE game.bets b SET win_amount = v.win
      FROM (VALUES ${values}) AS v(bet_id, win)
      WHERE b.bet_id = v.bet_id AND b.round_id = ${roundId}`);
    await tx.execute(sql`
      UPDATE game.rounds SET status = 'resolved', close_price = ${price}, winning_side = ${outcome.winningSide}
      WHERE id = ${roundId}`);
    this.logger.log(`Round ${roundId} resolved: ${outcome.winningSide} at ${price}, fee ${outcome.fee}`);
  }

  private async cancel(tx: Tx, roundId: string, reason: CancelReason, closePrice: string | null = null): Promise<void> {
    await tx.execute(sql`
      UPDATE game.rounds SET status = 'cancelled', cancel_reason = ${reason}, close_price = ${closePrice} WHERE id = ${roundId}`);
    this.logger.log(`Round ${roundId} cancelled: ${reason}`);
  }
}
