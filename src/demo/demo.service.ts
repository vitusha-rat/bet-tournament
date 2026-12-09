import { Inject, Injectable, Logger } from '@nestjs/common';
import Big from 'big.js';
import { sql } from 'drizzle-orm';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DB, type Db } from '../db/db.module.js';
import { DEMO_TOURNAMENT_NAME } from '../game/demo-tournament.js';
import type { CancelReason, Side } from '../game/payout.js';
import { PRICE_FEED, type PriceFeed } from '../game/price-feed.js';
import { isoUtc } from '../common/time.js';
import { RoundsService } from '../game/rounds.service.js';
import { RabbitService } from '../rabbit/rabbit.service.js';
import { TournamentsService } from '../tournaments/tournaments.service.js';
import { planBurst } from './burst.js';
import type { DemoPlayer } from './demo-auth.guard.js';

const PRICE_CACHE_MS = 2_000;
const MY_BETS_LIMIT = 10;
const BURST_CURRENCIES = ['USD', 'EUR', 'GBP'];

type Pool = { up: string; down: string };
type BetStatus = 'pending' | 'won' | 'lost' | 'cancelled' | 'rolled_back';

export interface MyBet {
  betId: string;
  roundId: number;
  side: Side;
  stake: string;
  winAmount: string | null;
  status: BetStatus;
  createdAt: string;
}

export interface DemoState {
  player: DemoPlayer;
  serverTime: string;
  price: { value: string; at: string } | null;
  open: { roundId: number; opensAt: string; locksAt: string; closesAt: string; pool: Pool; odds: { up: string | null; down: string | null } } | null;
  live: { roundId: number; locksAt: string; closesAt: string; lockPrice: string; pool: Pool } | null;
  lastResolved: {
    roundId: number;
    status: 'resolved' | 'cancelled';
    winningSide: Side | null;
    lockPrice: string | null;
    closePrice: string | null;
    cancelReason: CancelReason | null;
  } | null;
  myBets: MyBet[];
  tournament: { id: string; name: string; startsAt: string; endsAt: string } | null;
}

export interface BurstResult {
  published: number;
  settled: number;
  duplicates: number;
  rollbacks: number;
  tookMs: number;
}

interface RoundRow extends Record<string, unknown> {
  id: string;
  status: 'open' | 'locked' | 'resolved' | 'cancelled';
  accepting: boolean;
  opens_at: string;
  locks_at: string;
  closes_at: string;
  lock_price: string | null;
  close_price: string | null;
  winning_side: Side | null;
  cancel_reason: CancelReason | null;
  pool_up: string;
  pool_down: string;
}

interface BetRow extends Record<string, unknown> {
  bet_id: string;
  round_id: string;
  side: Side;
  stake: string;
  win_amount: string | null;
  round_status: RoundRow['status'];
  rolled_back: boolean;
  created_at: string;
}

const money = (value: string | null) => (value === null ? null : new Big(value).toFixed(2));

@Injectable()
export class DemoService {
  private readonly logger = new Logger(DemoService.name);
  private lastPrice: { value: string; at: string; fetchedMs: number } | null = null;
  private pricePending: Promise<void> | null = null;

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(PRICE_FEED) private readonly prices: PriceFeed,
    private readonly rounds: RoundsService,
    private readonly rabbit: RabbitService,
    private readonly tournaments: TournamentsService,
  ) {}

  async state(player: DemoPlayer): Promise<DemoState> {
    const [price, rounds, myBets, tournament] = await Promise.all([
      this.price(),
      this.recentRounds(),
      this.myBets(player.playerId),
      this.runningTournament(),
    ]);
    const open = rounds.find((r) => r.status === 'open' && r.accepting);
    const live = rounds.find((r) => r.status === 'locked');
    const last = rounds.find((r) => r.status === 'resolved' || r.status === 'cancelled');
    return {
      player,
      serverTime: new Date().toISOString(),
      price,
      open: open
        ? {
            roundId: Number(open.id),
            opensAt: open.opens_at,
            locksAt: open.locks_at,
            closesAt: open.closes_at,
            pool: { up: money(open.pool_up)!, down: money(open.pool_down)! },
            odds: { up: this.odds(open, 'up'), down: this.odds(open, 'down') },
          }
        : null,
      live: live
        ? {
            roundId: Number(live.id),
            locksAt: live.locks_at,
            closesAt: live.closes_at,
            lockPrice: money(live.lock_price)!,
            pool: { up: money(live.pool_up)!, down: money(live.pool_down)! },
          }
        : null,
      lastResolved: last
        ? {
            roundId: Number(last.id),
            status: last.status as 'resolved' | 'cancelled',
            winningSide: last.winning_side,
            lockPrice: money(last.lock_price),
            closePrice: money(last.close_price),
            cancelReason: last.cancel_reason,
          }
        : null,
      myBets,
      tournament,
    };
  }

  async placeBet(player: DemoPlayer, side: Side, amount: string, roundId?: number): Promise<MyBet> {
    const bet = await this.rounds.placeBet(player.playerId, side, amount, roundId);
    return { ...bet, stake: money(bet.stake)!, winAmount: null, status: 'pending' };
  }

  /** Marks the player's latest game bet that already went out as bet.settled for rollback; the outbox publishes it. Returns its betId or null. */
  rollbackLast(player: DemoPlayer): Promise<string | null> {
    return this.db.transaction(async (tx) => {
      const { rows } = await tx.execute<{ bet_id: string }>(sql`
        SELECT b.bet_id FROM game.bets b JOIN game.rounds r ON r.id = b.round_id
        WHERE b.player_id = ${player.playerId} AND b.rolled_back_at IS NULL
          AND r.status = 'resolved' AND r.published_at IS NOT NULL
        ORDER BY b.created_at DESC, b.bet_id DESC LIMIT 1
        FOR UPDATE OF b`);
      const betId = rows[0]?.bet_id;
      if (!betId) return null;
      await tx.execute(sql`UPDATE game.bets SET rolled_back_at = clock_timestamp() WHERE bet_id = ${betId}`);
      return betId;
    });
  }

  async burst(player: DemoPlayer): Promise<BurstResult> {
    const started = Date.now();
    const currencies = BURST_CURRENCIES.filter((c) => this.config.RATES_TO_USD.has(c));
    const plan = planBurst(player.playerId, currencies.length > 0 ? currencies : ['USD']);
    for (const message of plan.messages) await this.rabbit.publish(message.routingKey, message.body);
    this.logger.log(`Burst for ${player.playerId}: ${plan.messages.length} events`);
    return {
      published: plan.messages.length,
      settled: plan.settled,
      duplicates: plan.duplicates,
      rollbacks: plan.rollbacks,
      tookMs: Date.now() - started,
    };
  }

  private odds(round: RoundRow, side: Side): string | null {
    const sidePool = new Big(side === 'up' ? round.pool_up : round.pool_down);
    if (sidePool.eq(0)) return null;
    const total = new Big(round.pool_up).plus(round.pool_down);
    return total.times(new Big(1).minus(this.config.GAME_FEE)).div(sidePool).round(2, Big.roundDown).toFixed(2);
  }

  /** Cached for a couple of seconds; on failure the last known price is shown. */
  private async price(): Promise<DemoState['price']> {
    if (!this.lastPrice || Date.now() - this.lastPrice.fetchedMs > PRICE_CACHE_MS) {
      this.pricePending ??= this.prices
        .current()
        .then((value) => {
          const now = new Date();
          this.lastPrice = { value: new Big(value).toFixed(2), at: now.toISOString(), fetchedMs: now.getTime() };
        })
        .catch((error: Error) => this.logger.warn(error.message))
        .finally(() => (this.pricePending = null));
      await this.pricePending;
    }
    return this.lastPrice ? { value: this.lastPrice.value, at: this.lastPrice.at } : null;
  }

  private async recentRounds(): Promise<RoundRow[]> {
    const { rows } = await this.db.execute<RoundRow>(sql`
      SELECT r.id, r.status, r.lock_price, r.close_price, r.winning_side, r.cancel_reason,
             clock_timestamp() < r.locks_at AS accepting,
             ${isoUtc(sql`r.opens_at`)} AS opens_at, ${isoUtc(sql`r.locks_at`)} AS locks_at, ${isoUtc(sql`r.closes_at`)} AS closes_at,
             coalesce(sum(b.stake) FILTER (WHERE b.side = 'up'), 0)::text AS pool_up,
             coalesce(sum(b.stake) FILTER (WHERE b.side = 'down'), 0)::text AS pool_down
      FROM (SELECT * FROM game.rounds ORDER BY opens_at DESC LIMIT 6) r
      LEFT JOIN game.bets b ON b.round_id = r.id
      GROUP BY r.id, r.status, r.lock_price, r.close_price, r.winning_side, r.cancel_reason, r.opens_at, r.locks_at, r.closes_at
      ORDER BY r.opens_at DESC`);
    return rows;
  }

  private async myBets(playerId: string): Promise<MyBet[]> {
    const { rows } = await this.db.execute<BetRow>(sql`
      SELECT b.bet_id, b.round_id, b.side, b.stake, b.win_amount, r.status AS round_status,
             b.rolled_back_at IS NOT NULL AS rolled_back, ${isoUtc(sql`b.created_at`)} AS created_at
      FROM game.bets b JOIN game.rounds r ON r.id = b.round_id
      WHERE b.player_id = ${playerId}
      ORDER BY b.created_at DESC, b.bet_id DESC
      LIMIT ${MY_BETS_LIMIT}`);
    return rows.map((b) => ({
      betId: b.bet_id,
      roundId: Number(b.round_id),
      side: b.side,
      stake: money(b.stake)!,
      winAmount: b.round_status === 'resolved' ? money(b.win_amount) : null,
      status: betStatus(b),
      createdAt: b.created_at,
    }));
  }

  private async runningTournament(): Promise<DemoState['tournament']> {
    const running = (await this.tournaments.list()).filter((t) => t.status === 'running');
    const chosen = running.find((t) => t.name === DEMO_TOURNAMENT_NAME) ?? running[0];
    return chosen ? { id: chosen.id, name: chosen.name, startsAt: chosen.startsAt, endsAt: chosen.endsAt } : null;
  }
}

function betStatus(bet: BetRow): BetStatus {
  if (bet.rolled_back) return 'rolled_back';
  if (bet.round_status === 'cancelled') return 'cancelled';
  if (bet.round_status !== 'resolved') return 'pending';
  return new Big(bet.win_amount ?? 0).gt(0) ? 'won' : 'lost';
}
