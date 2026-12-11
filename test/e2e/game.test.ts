import type { StartedRabbitMQContainer } from '@testcontainers/rabbitmq';
import amqplib from 'amqplib';
import { sql } from 'drizzle-orm';
import { DemoService } from '../../src/demo/demo.service.js';
import { DEMO_TOURNAMENT_NAME } from '../../src/game/demo-tournament.js';
import { GameScheduler } from '../../src/game/game.scheduler.js';
import { OutboxService } from '../../src/game/outbox.service.js';
import type { PriceFeed, PriceQuote } from '../../src/game/price-feed.js';
import type { Candle } from '../../src/game/price-tape.js';
import { BetLimitError, PriceUnavailableError, RoundClosedError, RoundsService } from '../../src/game/rounds.service.js';
import { RabbitService } from '../../src/rabbit/rabbit.service.js';
import { BETS_EXCHANGE } from '../../src/rabbit/topology.js';
import { book, InsufficientFundsError, TopUpNotNeededError } from '../../src/game/wallet.js';
import { TournamentsService } from '../../src/tournaments/tournaments.service.js';
import { insertTournament, startPostgres, startRabbit, testConfig, type PgEnv } from './env.js';

/** Answers every moment with `price`; `asked` records the moments the oracle was asked about. */
class FakeFeed implements PriceFeed {
  price: string | null = null;
  fresh = true;
  readonly asked: number[] = [];
  priceAt(at: number): string | null {
    this.asked.push(at);
    return this.price;
  }
  quote(): PriceQuote | null {
    return { value: this.price ?? '1', at: new Date().toISOString(), fresh: this.fresh };
  }
  candles(): Candle[] {
    return [];
  }
}

interface Captured {
  routingKey: string;
  body: Record<string, string>;
}

let env: PgEnv;
let broker: StartedRabbitMQContainer;
let rabbit: RabbitService;
let connection: amqplib.ChannelModel;
let rounds: RoundsService;
let outbox: OutboxService;
let demo: DemoService;
let scheduler: GameScheduler;
const feed = new FakeFeed();
const captured: Captured[] = [];

beforeAll(async () => {
  [env, broker] = await Promise.all([startPostgres(), startRabbit()]);
  const config = testConfig({ RABBITMQ_URL: broker.getAmqpUrl(), DATABASE_URL: env.url, GAME_BOTS_MIN: '0', GAME_BOTS_MAX: '0' });
  rabbit = new RabbitService(config);
  await rabbit.ready();
  rounds = new RoundsService(env.db, config, feed);
  outbox = new OutboxService(env.db, rabbit);
  const tournaments = new TournamentsService(env.db);
  demo = new DemoService(env.db, config, feed, rounds, rabbit, tournaments);
  scheduler = new GameScheduler(rounds, outbox, tournaments, env.db);

  connection = await amqplib.connect(broker.getAmqpUrl());
  const channel = await connection.createChannel();
  const { queue } = await channel.assertQueue('', { exclusive: true });
  await channel.bindQueue(queue, BETS_EXCHANGE, 'bet.*');
  await channel.consume(queue, (msg) => {
    if (msg) captured.push({ routingKey: msg.fields.routingKey, body: JSON.parse(msg.content.toString()) as Record<string, string> });
  }, { noAck: true });
});

afterAll(async () => {
  await connection?.close();
  await rabbit?.onApplicationShutdown();
  await env?.pool.end();
  await Promise.all([env?.container.stop(), broker?.stop()]);
});

beforeEach(async () => {
  await env.pool.query('TRUNCATE game.wallet_ops, game.wallets, game.bets, game.rounds, tournaments CASCADE');
  captured.length = 0;
  feed.price = null;
  feed.fresh = true;
  feed.asked.length = 0;
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A round relative to the database clock, in seconds. */
async function insertRound(id: number, opensIn: number, locksIn: number, closesIn: number): Promise<void> {
  await env.pool.query(
    `INSERT INTO game.rounds (id, opens_at, locks_at, closes_at, status)
     VALUES ($1, clock_timestamp() + make_interval(secs => $2), clock_timestamp() + make_interval(secs => $3),
             clock_timestamp() + make_interval(secs => $4), 'open')`,
    [id, opensIn, locksIn, closesIn],
  );
}

async function insertBets(roundId: number, bets: [string, 'up' | 'down', string][]): Promise<void> {
  for (const [name, side, stake] of bets) {
    await env.pool.query('INSERT INTO game.bets (bet_id, round_id, player_id, side, stake) VALUES ($1, $2, $3, $4, $5)', [
      `g${roundId}-${name}`,
      roundId,
      name,
      side,
      stake,
    ]);
  }
}

const round = async (id: number) =>
  (
    await env.pool.query<{ status: string; cancel_reason: string | null; published_at: Date | null; closes_iso: string }>(
      `SELECT status, cancel_reason, published_at,
              to_char(closes_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS closes_iso
       FROM game.rounds WHERE id = $1`,
      [id],
    )
  ).rows[0]!;

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !predicate(); i++) await sleep(50);
  expect(predicate()).toBe(true);
}

/** Lock with one price, wait for closes_at, close with another. */
async function playRound(id: number, lockPrice: string, closePrice: string): Promise<void> {
  feed.price = lockPrice;
  await rounds.tick();
  expect((await round(id)).status).toBe('locked');
  await sleep(1_600);
  feed.price = closePrice;
  await rounds.tick();
}

/** Balance and the sum of the ledger, which must always agree. */
async function wallet(playerId: string): Promise<{ balance: string; ledger: string; kinds: string[] }> {
  const { rows } = await env.pool.query<{ balance: string; ledger: string; kinds: string[] }>(
    `SELECT w.balance::text, (SELECT sum(amount)::text FROM game.wallet_ops o WHERE o.player_id = w.player_id) AS ledger,
            (SELECT array_agg(kind ORDER BY id) FROM game.wallet_ops o WHERE o.player_id = w.player_id) AS kinds
     FROM game.wallets w WHERE w.player_id = $1`,
    [playerId],
  );
  return rows[0]!;
}

describe('game', () => {
  it('rejects a bet after locks_at and accepts one before it', async () => {
    await insertRound(101, -10, -0.5, 30);
    await expect(rounds.placeBet('alice', 'up', '10.00')).rejects.toBeInstanceOf(RoundClosedError);

    await insertRound(102, -1, 20, 50);
    const bet = await rounds.placeBet('alice', 'down', '10.00');
    expect(bet.betId).toMatch(/^g102-[0-9a-f-]{36}$/);
    expect(bet.roundId).toBe(102);
  });

  it('pauses bets while the price is stale', async () => {
    await insertRound(121, -1, 20, 50);
    feed.fresh = false;
    await expect(rounds.placeBet('alice', 'up', '10.00')).rejects.toBeInstanceOf(PriceUnavailableError);
    feed.fresh = true;
    expect((await rounds.placeBet('alice', 'up', '10.00')).roundId).toBe(121);
  });

  it('asks the oracle for the price at locks_at, not at the tick', async () => {
    await insertRound(131, -30, -3, 30);
    feed.price = '100';
    await rounds.tick();
    const { rows } = await env.pool.query<{ ms: number }>(
      'SELECT (extract(epoch FROM locks_at) * 1000)::float8 AS ms FROM game.rounds WHERE id = 131',
    );
    expect(feed.asked).toContain(rows[0]!.ms);
    expect((await round(131)).status).toBe('locked');
  });

  it('rejects a bet once the round is locked even before locks_at passes by the clock', async () => {
    await insertRound(111, -10, 20, 50);
    await env.pool.query("UPDATE game.rounds SET status = 'locked', lock_price = 1 WHERE id = 111");
    await expect(rounds.placeBet('alice', 'up', '10.00')).rejects.toBeInstanceOf(RoundClosedError);
  });

  it('resolves a two-sided round and publishes bet.settled with settledAt = closes_at, once', async () => {
    await insertRound(201, -30, -0.2, 1.2);
    await insertBets(201, [
      ['alice', 'up', '10.00'],
      ['bob', 'up', '20.00'],
      ['carol', 'down', '70.00'],
    ]);
    await playRound(201, '100', '101.5');

    const resolved = await round(201);
    expect(resolved.status).toBe('resolved');
    const { rows: wins } = await env.pool.query<{ bet_id: string; win_amount: string }>(
      'SELECT bet_id, win_amount FROM game.bets WHERE round_id = 201 ORDER BY bet_id',
    );
    expect(wins.map((w) => w.win_amount)).toEqual(['31.67', '63.33', '0.00']);

    expect(await outbox.publishPending()).toBe(1);
    await waitFor(() => captured.length === 3);
    const bySettled = Object.fromEntries(captured.map((c) => [c.body.betId, c]));
    expect(bySettled['g201-alice']).toEqual({
      routingKey: 'bet.settled',
      body: { betId: 'g201-alice', playerId: 'alice', currency: 'USD', stake: '10.00', winAmount: '31.67', settledAt: resolved.closes_iso },
    });
    expect(bySettled['g201-carol']?.body.winAmount).toBe('0.00');

    const publishedAt = (await round(201)).published_at;
    expect(publishedAt).not.toBeNull();
    expect(await outbox.publishPending()).toBe(0);
    await sleep(300);
    expect(captured).toHaveLength(3);
    expect((await round(201)).published_at).toEqual(publishedAt);

    // A crash before published_at was stored: the same batch goes out again with identical payloads.
    const first = captured.map((c) => JSON.stringify(c)).sort();
    await env.pool.query('UPDATE game.rounds SET published_at = NULL WHERE id = 201');
    captured.length = 0;
    expect(await outbox.publishPending()).toBe(1);
    await waitFor(() => captured.length === 3);
    expect(captured.map((c) => JSON.stringify(c)).sort()).toEqual(first);
  });

  it('cancels a one-sided round and publishes bet.rollback for each bet', async () => {
    await insertRound(301, -30, -0.2, 1.2);
    await insertBets(301, [
      ['alice', 'up', '10.00'],
      ['bob', 'up', '5.00'],
    ]);
    await playRound(301, '100', '99');

    expect(await round(301)).toMatchObject({ status: 'cancelled', cancel_reason: 'one_sided' });
    expect(await outbox.publishPending()).toBe(1);
    await waitFor(() => captured.length === 2);
    expect(captured.map((c) => c.routingKey)).toEqual(['bet.rollback', 'bet.rollback']);
    expect(captured.map((c) => c.body).sort((a, b) => a.betId!.localeCompare(b.betId!))).toEqual([
      { betId: 'g301-alice' },
      { betId: 'g301-bob' },
    ]);
  });

  it('cancels a round when the feed had no price at locks_at', async () => {
    await insertRound(401, -50, -20, 10);
    await insertBets(401, [['alice', 'up', '10.00']]);
    await rounds.tick();
    expect(await round(401)).toMatchObject({ status: 'cancelled', cancel_reason: 'price_unavailable' });
  });

  it('moves no money for bets that were never debited, on payout, refund or rollback', async () => {
    await insertRound(901, -30, -0.2, 1.2);
    await insertBets(901, [
      ['alice', 'up', '100.00'],
      ['bob', 'down', '100.00'],
    ]);
    await playRound(901, '100', '101');
    expect((await round(901)).status).toBe('resolved');
    expect(await outbox.publishPending()).toBe(1);
    expect(await demo.rollbackLast({ playerId: 'alice', name: 'alice' })).toMatchObject({ betId: 'g901-alice' });
    expect(await demo.rollbackLast({ playerId: 'bob', name: 'bob' })).toMatchObject({ betId: 'g901-bob' });
    expect((await env.pool.query('SELECT 1 FROM game.wallet_ops')).rowCount).toBe(0);
    expect((await env.pool.query('SELECT 1 FROM game.wallets')).rowCount).toBe(0);
  });

  it('rejects a bet at once while the tick holds the round, without waiting for it', async () => {
    await insertRound(501, -5, 20, 50);
    const holder = await env.pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM game.rounds WHERE id = 501 FOR UPDATE');
      const started = Date.now();
      await expect(rounds.placeBet('alice', 'up', '10.00')).rejects.toBeInstanceOf(RoundClosedError);
      expect(Date.now() - started).toBeLessThan(1_000);
      await holder.query('COMMIT');
    } finally {
      holder.release();
    }
    expect((await env.pool.query('SELECT 1 FROM game.bets WHERE round_id = 501')).rowCount).toBe(0);
  });

  it('accepts at most 5 bets per player per round and only for the expected round', async () => {
    await insertRound(601, -1, 20, 50);
    for (let i = 0; i < 5; i++) await rounds.placeBet('alice', 'up', '1.00', 601);
    await expect(rounds.placeBet('alice', 'down', '1.00', 601)).rejects.toBeInstanceOf(BetLimitError);
    await expect(rounds.placeBet('bob', 'down', '1.00', 600)).rejects.toBeInstanceOf(RoundClosedError);
    expect((await rounds.placeBet('bob', 'down', '1.00', 601)).roundId).toBe(601);
  });

  it('publishes a requested rollback from the outbox exactly once', async () => {
    await insertRound(701, -30, -0.2, 1.2);
    await insertBets(701, [
      ['alice', 'up', '10.00'],
      ['bob', 'down', '10.00'],
    ]);
    await playRound(701, '100', '101');
    expect(await outbox.publishPending()).toBe(1);
    await waitFor(() => captured.length === 2);
    captured.length = 0;

    expect(await demo.rollbackLast({ playerId: 'alice', name: 'alice' })).toEqual({ betId: 'g701-alice', hadPoints: true });
    await sleep(300);
    expect(captured).toEqual([]);

    expect(await outbox.publishPending()).toBe(1);
    await waitFor(() => captured.length === 1);
    expect(captured[0]).toEqual({ routingKey: 'bet.rollback', body: { betId: 'g701-alice' } });
    expect(await outbox.publishPending()).toBe(0);
    await sleep(300);
    expect(captured).toHaveLength(1);
  });

  it('debits stakes under the wallet lock and refuses what the balance cannot cover', async () => {
    await insertRound(801, -1, 20, 50);
    const outcomes = await Promise.allSettled(Array.from({ length: 5 }, () => rounds.placeBet('bob', 'up', '300.00')));
    expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(3);
    for (const o of outcomes.filter((o) => o.status === 'rejected')) expect(o.reason).toBeInstanceOf(InsufficientFundsError);
    expect(await wallet('bob')).toMatchObject({ balance: '100.00', ledger: '100.00' });

    await rounds.placeBet('alice', 'up', '999.50');
    await expect(rounds.placeBet('alice', 'up', '1.00')).rejects.toBeInstanceOf(InsufficientFundsError);
    await expect(demo.topUp({ playerId: 'bob', name: 'bob' })).rejects.toBeInstanceOf(TopUpNotNeededError);
    expect(await demo.topUp({ playerId: 'alice', name: 'alice' })).toBe('1000.00');
    expect(await wallet('alice')).toEqual({ balance: '1000.00', ledger: '1000.00', kinds: ['grant', 'stake', 'topup'] });
  });

  it('credits payouts, voids a rolled-back bet and never books an entry twice', async () => {
    await insertRound(811, -1, 1, 2.6);
    await rounds.placeBet('alice', 'up', '10.00', 811);
    await rounds.placeBet('carol', 'down', '30.00', 811);
    await sleep(1_100);
    await playRound(811, '100', '101');
    expect((await round(811)).status).toBe('resolved');
    // Pool 40, fee 2.00: alice takes the whole 38.00 prize.
    expect(await wallet('alice')).toMatchObject({ balance: '1028.00', ledger: '1028.00' });
    expect(await wallet('carol')).toMatchObject({ balance: '970.00', ledger: '970.00' });

    await env.db.transaction((tx) =>
      book(tx, sql`SELECT player_id, 'payout'::text, win_amount, bet_id FROM game.bets WHERE round_id = 811 AND win_amount > 0`),
    );
    expect((await wallet('alice')).balance).toBe('1028.00');

    expect(await outbox.publishPending()).toBe(1);
    await demo.rollbackLast({ playerId: 'alice', name: 'alice' });
    await demo.rollbackLast({ playerId: 'carol', name: 'carol' });
    expect(await wallet('alice')).toEqual({ balance: '1000.00', ledger: '1000.00', kinds: ['grant', 'stake', 'payout', 'void'] });
    expect(await wallet('carol')).toEqual({ balance: '1000.00', ledger: '1000.00', kinds: ['grant', 'stake', 'void'] });
  });

  it('refunds the stake when the round is cancelled', async () => {
    await insertRound(821, -1, 1, 2.6);
    await rounds.placeBet('alice', 'up', '5.00', 821);
    expect((await wallet('alice')).balance).toBe('995.00');
    await sleep(1_100);
    await playRound(821, '100', '101');
    expect(await round(821)).toMatchObject({ status: 'cancelled', cancel_reason: 'one_sided' });
    expect(await wallet('alice')).toEqual({ balance: '1000.00', ledger: '1000.00', kinds: ['grant', 'stake', 'refund'] });
  });

  it('keeps foreign tournaments untouched and manages only the demo one', async () => {
    const hour = 3_600_000;
    const window = () => [new Date(Date.now() - hour).toISOString(), new Date(Date.now() + hour).toISOString()] as const;
    const foreignId = await insertTournament(env.pool, ...window(), 'Чужой турнир');
    const endsAt = async (id: string) => (await env.pool.query<{ t: string }>('SELECT ends_at::text AS t FROM tournaments WHERE id = $1', [id])).rows[0]!.t;
    const foreignEnd = await endsAt(foreignId);

    // Warm connections first, so the parallel checks are not serialized by connection setup.
    await Promise.all(Array.from({ length: 8 }, () => env.pool.query('SELECT pg_sleep(0.05)')));
    await Promise.all(Array.from({ length: 4 }, () => scheduler.ensureDemoTournament()));
    await scheduler.ensureDemoTournament();
    expect(await endsAt(foreignId)).toBe(foreignEnd);
    const { rows: demoRows } = await env.pool.query<{ id: string }>('SELECT id FROM tournaments WHERE name = $1', [DEMO_TOURNAMENT_NAME]);
    expect(demoRows).toHaveLength(1);

    const demoId = await insertTournament(env.pool, ...window(), DEMO_TOURNAMENT_NAME);
    await scheduler.ensureDemoTournament();
    expect(Date.parse(await endsAt(demoId)) - Date.now()).toBeGreaterThan(6 * 24 * hour);
    expect(await endsAt(foreignId)).toBe(foreignEnd);
  });
});
