import { randomUUID } from 'node:crypto';
import Big from 'big.js';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { sql, type SQL } from 'drizzle-orm';
import { pgErrorCode } from '../common/pg-error.js';
import { isoUtc } from '../common/time.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DB, type Db, type Tx } from '../db/db.module.js';
import { botBets } from './bots.js';
import { resolveRound, type CancelReason, type Side } from './payout.js';
import { PRICE_FEED, type PriceFeed } from './price-feed.js';
import { book, InsufficientFundsError, lockWallet } from './wallet.js';

export const TICK_LOCK_KEY = 7_340_101;
export const MAX_BETS_PER_ROUND = 5;

export class RoundClosedError extends Error {}
export class BetLimitError extends Error {}
export class PriceUnavailableError extends Error {}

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
  /** locks_at for an open round, closes_at for a locked one, epoch ms. */
  at_ms: number;
}

/** 55P03: the tick holds the round, so it is past locks_at and no longer takes bets. */
async function lockRoundForBet(tx: Tx, roundId: string): Promise<void> {
  try {
    await tx.execute(sql`SELECT id FROM game.rounds WHERE id = ${roundId} FOR SHARE NOWAIT`);
  } catch (error) {
    if (pgErrorCode(error) === '55P03') throw new RoundClosedError();
    throw error;
  }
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
   * Bets go to the latest started round. The round is chosen first, its row is share-locked, and only then is it
   * checked as a separate statement (a fresh snapshot), so a bet cannot slip in after the tick fixed the round.
   * Without a fresh price the round may get cancelled, so bets pause.
   * The wallet lock comes first and serialises one player's bets. The round lock never waits: the tick holds a round
   * only while advancing it past locks_at, and then takes the bettors' wallets, so waiting here could deadlock.
   */
  async placeBet(playerId: string, side: Side, stake: string, expectedRoundId?: number): Promise<PlacedBet> {
    if (!this.prices.quote()?.fresh) throw new PriceUnavailableError();
    return this.db.transaction(async (tx) => {
      const balance = await lockWallet(tx, playerId);
      const { rows: latest } = await tx.execute<{ id: string }>(
        sql`SELECT id FROM game.rounds WHERE opens_at <= clock_timestamp() ORDER BY opens_at DESC LIMIT 1`,
      );
      const roundId = latest[0]?.id;
      if (!roundId || (expectedRoundId !== undefined && Number(roundId) !== expectedRoundId)) throw new RoundClosedError();

      await lockRoundForBet(tx, roundId);
      const { rows: state } = await tx.execute<{ accepting: boolean; own_bets: string }>(sql`
        SELECT r.status = 'open' AND clock_timestamp() < r.locks_at AS accepting,
               (SELECT count(*) FROM game.bets WHERE round_id = r.id AND player_id = ${playerId})::text AS own_bets
        FROM game.rounds r WHERE r.id = ${roundId}`);
      if (!state[0]?.accepting) throw new RoundClosedError();
      if (Number(state[0].own_bets) >= MAX_BETS_PER_ROUND) throw new BetLimitError();
      if (Big(balance).lt(stake)) throw new InsufficientFundsError(balance);

      const betId = `g${roundId}-${randomUUID()}`;
      const { rows: inserted } = await tx.execute<{ created_at: string }>(sql`
        INSERT INTO game.bets (bet_id, round_id, player_id, side, stake)
        VALUES (${betId}, ${roundId}, ${playerId}, ${side}, ${stake})
        RETURNING ${isoUtc(sql`created_at`)} AS created_at`);
      await book(tx, sql`VALUES (${playerId}::text, 'stake', -${stake}::numeric, ${betId}::text)`);
      return { betId, roundId: Number(roundId), side, stake, createdAt: inserted[0]!.created_at };
    });
  }

  /** One scheduler step: open the current round, then fix the lock or close price of every due round. */
  async tick(): Promise<void> {
    await this.db.transaction(async (tx) => {
      const { rows } = await tx.execute<{ locked: boolean }>(sql`SELECT pg_try_advisory_xact_lock(${TICK_LOCK_KEY}) AS locked`);
      if (!rows[0]!.locked) return;
      await this.openCurrentRound(tx);
      const { rows: due } = await tx.execute<{ id: string }>(sql`
        SELECT id FROM game.rounds
        WHERE (status = 'open' AND locks_at <= clock_timestamp()) OR (status = 'locked' AND closes_at <= clock_timestamp())
        ORDER BY id`);
      for (const { id } of due) await this.advance(tx, id);
    });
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

  /**
   * At most one transition per round per tick; the row lock is the same one placeBet takes. The price is the one at
   * locks_at or closes_at, not at the moment of the tick. The tape is stamped by this process's clock, so the round waits
   * until that clock passes the moment too; after that no trade can still land before it, and a missing price cancels the round.
   */
  private async advance(tx: Tx, roundId: string): Promise<void> {
    const { rows } = await tx.execute<DueRound>(sql`
      WITH r AS (
        SELECT id, status, lock_price, CASE WHEN status = 'open' THEN locks_at ELSE closes_at END AS due_at
        FROM game.rounds
        WHERE id = ${roundId}
          AND ((status = 'open' AND locks_at <= clock_timestamp()) OR (status = 'locked' AND closes_at <= clock_timestamp()))
        FOR UPDATE
      )
      SELECT id, status, lock_price, (extract(epoch FROM due_at) * 1000)::float8 AS at_ms FROM r`);
    const round = rows[0];
    if (!round || Date.now() <= round.at_ms) return;
    const price = this.prices.priceAt(round.at_ms);
    if (price === null) {
      await this.cancel(tx, roundId, 'price_unavailable');
      return;
    }

    if (round.status === 'open') {
      await tx.execute(sql`UPDATE game.rounds SET status = 'locked', lock_price = ${price} WHERE id = ${roundId}`);
      this.logger.log(`Round ${roundId} locked at ${price}`);
      return;
    }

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
    await this.settleWallets(tx, roundId, 'payout', sql`win_amount`);
    await tx.execute(sql`
      UPDATE game.rounds SET status = 'resolved', close_price = ${price}, winning_side = ${outcome.winningSide}
      WHERE id = ${roundId}`);
    this.logger.log(`Round ${roundId} resolved: ${outcome.winningSide} at ${price}, fee ${outcome.fee}`);
  }

  private async cancel(tx: Tx, roundId: string, reason: CancelReason, closePrice: string | null = null): Promise<void> {
    await tx.execute(sql`
      UPDATE game.rounds SET status = 'cancelled', cancel_reason = ${reason}, close_price = ${closePrice} WHERE id = ${roundId}`);
    await this.settleWallets(tx, roundId, 'refund', sql`stake`);
    this.logger.log(`Round ${roundId} cancelled: ${reason}`);
  }

  /**
   * Credits the bets of a finished round whose stake was debited: the payout of a resolved round, the stake of a
   * cancelled one. Bots and bets placed before wallets existed paid nothing, so they get nothing.
   */
  private async settleWallets(tx: Tx, roundId: string, kind: 'payout' | 'refund', amount: SQL): Promise<void> {
    await book(tx, sql`
      SELECT b.player_id, ${kind}::text, b.${amount}, b.bet_id
      FROM game.bets b JOIN game.wallet_ops o ON o.bet_id = b.bet_id AND o.kind = 'stake'
      WHERE b.round_id = ${roundId} AND b.${amount} > 0`);
  }
}
