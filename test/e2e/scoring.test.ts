import pg from 'pg';
import { LeaderboardService } from '../../src/leaderboard/leaderboard.service.js';
import type { BetSettled } from '../../src/scoring/events.js';
import { RetryLaterError, ScoringService } from '../../src/scoring/scoring.service.js';
import { insertTournament, startPostgres, testConfig, type PgEnv } from './env.js';

let env: PgEnv;
let scoring: ScoringService;
let leaderboard: LeaderboardService;

beforeAll(async () => {
  env = await startPostgres();
  scoring = new ScoringService(env.db, testConfig({}));
  leaderboard = new LeaderboardService(env.db);
});

afterAll(async () => {
  await env.pool.end();
  await env.container.stop();
});

beforeEach(async () => {
  await env.pool.query('TRUNCATE bet_awards, tournament_scores, bets, tournaments CASCADE');
});

let seq = 0;
const settled = (over: Partial<BetSettled> = {}): BetSettled => ({
  betId: `b${++seq}`,
  playerId: 'alice',
  currency: 'USD',
  stake: '100',
  winAmount: '150',
  settledAt: '2026-01-01T12:00:00Z',
  ...over,
});

const score = async (pool: pg.Pool, t: string, p: string) =>
  (
    await pool.query<{ points: string; reached_at: Date }>(
      'SELECT points, reached_at FROM tournament_scores WHERE tournament_id = $1 AND player_id = $2',
      [t, p],
    )
  ).rows[0];

describe('settled', () => {
  it('adds floor(net win in USD) to every tournament whose window contains settledAt', async () => {
    const jan = await insertTournament(env.pool, '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z');
    const day = await insertTournament(env.pool, '2026-01-01T12:00:00Z', '2026-01-02T00:00:00Z');
    const before = await insertTournament(env.pool, '2025-12-01T00:00:00Z', '2026-01-01T12:00:00Z');

    const out = await scoring.settle(settled({ currency: 'EUR', stake: '100', winAmount: '150.99' }));

    expect(out).toEqual({ kind: 'applied', points: 55, tournaments: 2 });
    expect((await score(env.pool, jan, 'alice'))?.points).toBe('55');
    expect((await score(env.pool, day, 'alice'))?.points).toBe('55');
    expect(await score(env.pool, before, 'alice')).toBeUndefined();
  });

  it('gives no points when the payout does not exceed the stake', async () => {
    const t = await insertTournament(env.pool, '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z');
    expect(await scoring.settle(settled({ winAmount: '100' }))).toEqual({ kind: 'applied', points: 0, tournaments: 0 });
    expect(await score(env.pool, t, 'alice')).toBeUndefined();
  });

  it('ignores an exact duplicate and dead-letters a conflicting one', async () => {
    await insertTournament(env.pool, '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z');
    const e = settled();
    await scoring.settle(e);
    expect(await scoring.settle({ ...e, stake: '100.00000000' })).toEqual({ kind: 'duplicate' });
    expect(await scoring.settle({ ...e, winAmount: '500' })).toEqual({ kind: 'rejected', reason: 'settled_conflict' });
  });

  it('rejects an unknown currency without storing the bet', async () => {
    expect(await scoring.settle(settled({ betId: 'x1', currency: 'XYZ' }))).toEqual({ kind: 'rejected', reason: 'unknown_currency' });
    expect((await env.pool.query("SELECT 1 FROM bets WHERE bet_id = 'x1'")).rowCount).toBe(0);
  });

  it('delays slightly future events and rejects far future ones', async () => {
    const soon = new Date(Date.now() + 10_000).toISOString();
    const far = new Date(Date.now() + 3_600_000).toISOString();
    await expect(scoring.settle(settled({ settledAt: soon }))).rejects.toBeInstanceOf(RetryLaterError);
    expect(await scoring.settle(settled({ settledAt: far }))).toEqual({ kind: 'rejected', reason: 'settled_in_future' });
  });
});

describe('rollback', () => {
  it('removes the points and recomputes reachedAt from the remaining bets', async () => {
    const t = await insertTournament(env.pool, '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z');
    await scoring.settle(settled({ betId: 'r1', winAmount: '110', settledAt: '2026-01-01T09:00:00Z' }));
    await scoring.settle(settled({ betId: 'r2', winAmount: '120', settledAt: '2026-01-01T11:00:00Z' }));

    expect(await scoring.rollback({ betId: 'r2' })).toEqual({ kind: 'rolled_back', tournaments: 1 });
    const s = await score(env.pool, t, 'alice');
    expect(s?.points).toBe('10');
    expect(s?.reached_at.toISOString()).toBe('2026-01-01T09:00:00.000Z');

    expect(await scoring.rollback({ betId: 'r2' })).toEqual({ kind: 'duplicate' });
    await scoring.rollback({ betId: 'r1' });
    expect(await score(env.pool, t, 'alice')).toBeUndefined();
  });

  it('leaves a tombstone when it arrives first, and the late settled is rejected', async () => {
    const t = await insertTournament(env.pool, '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z');
    expect(await scoring.rollback({ betId: 'early' })).toEqual({ kind: 'tombstoned' });
    expect(await scoring.settle(settled({ betId: 'early' }))).toEqual({ kind: 'rejected', reason: 'settled_after_rollback' });
    expect(await score(env.pool, t, 'alice')).toBeUndefined();
  });

  it('treats a redelivered settled after its rollback as a duplicate', async () => {
    await insertTournament(env.pool, '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z');
    const e = settled({ betId: 'redelivered' });
    await scoring.settle(e);
    await scoring.rollback({ betId: e.betId });
    expect(await scoring.settle(e)).toEqual({ kind: 'duplicate' });
  });
});

describe('concurrency', () => {
  it('keeps exact totals and reachedAt under parallel settles, duplicates and rollbacks', async () => {
    const a = await insertTournament(env.pool, '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z');
    const b = await insertTournament(env.pool, '2026-01-01T00:00:00Z', '2026-03-01T00:00:00Z');
    const events = Array.from({ length: 60 }, (_, i) =>
      settled({ betId: `c${i}`, winAmount: String(100 + i + 1), settledAt: `2026-01-01T10:${String(i).padStart(2, '0')}:00Z` }),
    );
    // The latest bet is rolled back too, so reachedAt has to fall back to an earlier one.
    const rolledBack = new Set(events.filter((_, i) => i % 3 === 0 || i === events.length - 1).map((e) => e.betId));

    await Promise.all([
      ...events.flatMap((e) => [scoring.settle(e), scoring.settle(e)]),
      ...[...rolledBack].map((betId) => scoring.rollback({ betId })),
    ]);

    const kept = events.filter((e) => !rolledBack.has(e.betId));
    const expected = kept.reduce((sum, e) => sum + Number(e.winAmount) - 100, 0);
    const latest = kept.map((e) => e.settledAt).sort().at(-1)!;
    for (const t of [a, b]) {
      const s = await score(env.pool, t, 'alice');
      expect(Number(s?.points)).toBe(expected);
      expect(s?.reached_at.toISOString()).toBe(new Date(latest).toISOString());
    }
    const awards = await env.pool.query('SELECT count(*)::int AS n FROM bet_awards');
    expect(awards.rows[0].n).toBe(kept.length * 2);
  });
});

describe('many players at once', () => {
  it('credits every player only their own bets when they settle in the same instant', async () => {
    const t = await insertTournament(env.pool, '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z');
    const players = Array.from({ length: 40 }, (_, i) => `p${String(i).padStart(2, '0')}`);
    const events = players.flatMap((playerId, i) =>
      [1, 2, 3].map((k) => settled({ betId: `${playerId}-${k}`, playerId, winAmount: String(100 + (i + 1) * k) })),
    );
    const rolledBack = new Set(events.filter((_, j) => j % 4 === 0).map((e) => e.betId));

    await Promise.all([
      ...events.flatMap((e) => [scoring.settle(e), scoring.settle(e)]),
      ...[...rolledBack].map((betId) => scoring.rollback({ betId })),
    ]);

    const expected = new Map<string, number>();
    for (const e of events.filter((e) => !rolledBack.has(e.betId))) {
      expected.set(e.playerId, (expected.get(e.playerId) ?? 0) + Number(e.winAmount) - 100);
    }
    const { rows } = await env.pool.query<{ player_id: string; points: string }>(
      'SELECT player_id, points FROM tournament_scores WHERE tournament_id = $1',
      [t],
    );
    expect(new Map(rows.map((r) => [r.player_id, Number(r.points)]))).toEqual(expected);
    const foreign = await env.pool.query('SELECT 1 FROM bet_awards a JOIN bets b USING (bet_id) WHERE a.player_id <> b.player_id');
    expect(foreign.rowCount).toBe(0);

    // Every bet has the same settledAt, so equal scores are ordered by playerId.
    const order = [...expected].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([playerId]) => playerId);
    expect((await leaderboard.get(t)).top.map((e) => e.playerId)).toEqual(order);
  });
});

describe('large sums', () => {
  it('keeps a score above 2^53 exact through a rollback', async () => {
    const t = await insertTournament(env.pool, '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z');
    const gold = new ScoringService(env.db, testConfig({ RATES_TO_USD: '{"XAU":"1000"}' }));
    const big = { playerId: 'whale', currency: 'XAU', stake: '1', winAmount: '999999999999.001' };
    for (let i = 0; i < 10; i++) await gold.settle(settled(big));
    const small = settled({ ...big, winAmount: '1.001' });
    await gold.settle(small);
    expect((await score(env.pool, t, 'whale'))?.points).toBe('9999999999980011');

    await gold.rollback({ betId: small.betId });
    expect((await score(env.pool, t, 'whale'))?.points).toBe('9999999999980010');
    expect((await leaderboard.get(t, 'whale')).me?.points).toBe('9999999999980010');
  });
});

describe('leaderboard', () => {
  it('orders by points, then by who reached the score earlier, and ranks a player outside the top', async () => {
    const t = await insertTournament(env.pool, '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z');
    await scoring.settle(settled({ playerId: 'bob', winAmount: '150', settledAt: '2026-01-01T12:05:00Z' }));
    await scoring.settle(settled({ playerId: 'ann', winAmount: '150', settledAt: '2026-01-01T12:00:00Z' }));
    await scoring.settle(settled({ playerId: 'vova', winAmount: '140' }));
    for (let i = 0; i < 105; i++) {
      await scoring.settle(settled({ playerId: `p${String(i).padStart(3, '0')}`, winAmount: '120' }));
    }
    await scoring.settle(settled({ playerId: 'last', winAmount: '101' }));

    const board = await leaderboard.get(t, 'last');
    expect(board.top).toHaveLength(100);
    expect(board.top.slice(0, 3)).toEqual([
      { rank: 1, playerId: 'ann', points: '50' },
      { rank: 2, playerId: 'bob', points: '50' },
      { rank: 3, playerId: 'vova', points: '40' },
    ]);
    expect(board.me).toEqual({ playerId: 'last', points: '1', rank: 109 });

    expect((await leaderboard.get(t, 'bob')).me).toEqual({ playerId: 'bob', points: '50', rank: 2 });
    // Outside the top with the same points and time as others: playerId decides.
    expect((await leaderboard.get(t, 'p104')).me).toEqual({ playerId: 'p104', points: '20', rank: 108 });
    expect((await leaderboard.get(t, 'nobody')).me).toEqual({ playerId: 'nobody', points: '0', rank: null });
    expect((await leaderboard.get(t)).me).toBeNull();
  });
});
