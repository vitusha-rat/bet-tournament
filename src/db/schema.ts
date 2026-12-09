import { sql } from 'drizzle-orm';
import { bigint, boolean, check, index, numeric, pgSchema, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'string', precision: 6 });

export const tournaments = pgTable(
  'tournaments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    startsAt: ts('starts_at').notNull(),
    endsAt: ts('ends_at').notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [check('tournaments_window_check', sql`${t.endsAt} > ${t.startsAt}`), index('tournaments_window_idx').on(t.startsAt, t.endsAt)],
);

/**
 * One row per betId ever seen. A rollback that arrives first leaves a tombstone
 * (status rolled_back, settled fields null); a rollback after settled keeps them.
 */
export const bets = pgTable(
  'bets',
  {
    betId: text('bet_id').primaryKey(),
    status: text('status', { enum: ['settled', 'rolled_back'] }).notNull(),
    playerId: text('player_id'),
    currency: text('currency'),
    stake: numeric('stake', { precision: 21, scale: 8 }),
    winAmount: numeric('win_amount', { precision: 21, scale: 8 }),
    rateToUsd: numeric('rate_to_usd', { precision: 20, scale: 10 }),
    points: bigint('points', { mode: 'number' }),
    settledAt: ts('settled_at'),
    rolledBackAt: ts('rolled_back_at'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    check('bets_status_check', sql`${t.status} IN ('settled', 'rolled_back')`),
    check('bets_rollback_time_check', sql`(${t.status} = 'rolled_back') = (${t.rolledBackAt} IS NOT NULL)`),
    check(
      'bets_settled_fields_check',
      sql`num_nulls(${t.playerId}, ${t.currency}, ${t.stake}, ${t.winAmount}, ${t.rateToUsd}, ${t.points}, ${t.settledAt}) IN (0, 7)
          AND (${t.status} = 'rolled_back' OR ${t.playerId} IS NOT NULL)`,
    ),
    check('bets_points_check', sql`${t.points} >= 0`),
  ],
);

/** Points a bet currently gives in each tournament (only positive ones). Removed on rollback. */
export const betAwards = pgTable(
  'bet_awards',
  {
    betId: text('bet_id').notNull().references(() => bets.betId),
    tournamentId: uuid('tournament_id').notNull().references(() => tournaments.id),
    playerId: text('player_id').notNull(),
    points: bigint('points', { mode: 'number' }).notNull(),
    settledAt: ts('settled_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.betId, t.tournamentId] }),
    check('bet_awards_points_check', sql`${t.points} > 0`),
    index('bet_awards_player_idx').on(t.tournamentId, t.playerId, t.settledAt.desc()),
  ],
);

/** Leaderboard aggregate; a row exists only while the player has points in the tournament. */
export const tournamentScores = pgTable(
  'tournament_scores',
  {
    tournamentId: uuid('tournament_id').notNull().references(() => tournaments.id),
    playerId: text('player_id').notNull(),
    points: bigint('points', { mode: 'number' }).notNull(),
    reachedAt: ts('reached_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tournamentId, t.playerId] }),
    check('tournament_scores_points_check', sql`${t.points} > 0`),
    index('tournament_scores_rank_idx').on(t.tournamentId, t.points.desc(), t.reachedAt.asc(), t.playerId.asc()),
  ],
);

// Demo game: an independent event producer. It never reads or writes the tables above.
export const game = pgSchema('game');

export const gameRounds = game.table(
  'rounds',
  {
    id: bigint('id', { mode: 'number' }).primaryKey(),
    opensAt: ts('opens_at').notNull(),
    locksAt: ts('locks_at').notNull(),
    closesAt: ts('closes_at').notNull(),
    status: text('status', { enum: ['open', 'locked', 'resolved', 'cancelled'] }).notNull(),
    lockPrice: numeric('lock_price', { precision: 20, scale: 8 }),
    closePrice: numeric('close_price', { precision: 20, scale: 8 }),
    winningSide: text('winning_side', { enum: ['up', 'down'] }),
    cancelReason: text('cancel_reason'),
    publishedAt: ts('published_at'),
  },
  (t) => [
    index('rounds_unpublished_idx').on(t.closesAt).where(sql`${t.publishedAt} IS NULL`),
    index('rounds_opens_idx').on(t.opensAt.desc()),
    // The tick looks for due rounds every second; only the last two or three are open or locked.
    index('rounds_active_idx').on(t.id).where(sql`${t.status} IN ('open', 'locked')`),
  ],
);

export const gameBets = game.table(
  'bets',
  {
    betId: text('bet_id').primaryKey(),
    roundId: bigint('round_id', { mode: 'number' }).notNull().references(() => gameRounds.id),
    playerId: text('player_id').notNull(),
    side: text('side', { enum: ['up', 'down'] }).notNull(),
    stake: numeric('stake', { precision: 14, scale: 2 }).notNull(),
    winAmount: numeric('win_amount', { precision: 14, scale: 2 }),
    isBot: boolean('is_bot').notNull().default(false),
    createdAt: ts('created_at').notNull().defaultNow(),
    rolledBackAt: ts('rolled_back_at'),
    rollbackPublishedAt: ts('rollback_published_at'),
  },
  (t) => [
    index('game_bets_round_idx').on(t.roundId),
    index('game_bets_player_idx').on(t.playerId, t.createdAt.desc()),
    index('game_bets_rollback_unpublished_idx')
      .on(t.rolledBackAt)
      .where(sql`${t.rolledBackAt} IS NOT NULL AND ${t.rollbackPublishedAt} IS NULL`),
  ],
);

/** Demo balance of a player; it always equals the sum of the player's wallet_ops. Bots have no wallet. */
export const gameWallets = game.table('wallets', {
  playerId: text('player_id').primaryKey(),
  balance: numeric('balance', { precision: 14, scale: 2 }).notNull(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** Ledger of balance changes. A bet gets each kind of entry at most once. */
export const gameWalletOps = game.table(
  'wallet_ops',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    playerId: text('player_id').notNull().references(() => gameWallets.playerId),
    kind: text('kind', { enum: ['grant', 'stake', 'payout', 'refund', 'void', 'topup'] }).notNull(),
    amount: numeric('amount', { precision: 14, scale: 2 }).notNull(),
    betId: text('bet_id').references(() => gameBets.betId),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    check('wallet_ops_kind_check', sql`${t.kind} IN ('grant', 'stake', 'payout', 'refund', 'void', 'topup')`),
    check('wallet_ops_bet_check', sql`(${t.betId} IS NULL) = (${t.kind} IN ('grant', 'topup'))`),
    uniqueIndex('wallet_ops_bet_kind_idx').on(t.betId, t.kind).where(sql`${t.betId} IS NOT NULL`),
    index('wallet_ops_player_idx').on(t.playerId),
  ],
);
