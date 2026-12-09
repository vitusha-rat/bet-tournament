import type { StartedRabbitMQContainer } from '@testcontainers/rabbitmq';
import amqplib from 'amqplib';
import { OutboxService } from '../../src/game/outbox.service.js';
import type { PriceFeed } from '../../src/game/price-feed.js';
import { RoundClosedError, RoundsService } from '../../src/game/rounds.service.js';
import { RabbitService } from '../../src/rabbit/rabbit.service.js';
import { BETS_EXCHANGE } from '../../src/rabbit/topology.js';
import { startPostgres, startRabbit, testConfig, type PgEnv } from './env.js';

class FakeFeed implements PriceFeed {
  price: string | null = null;
  current(): Promise<string> {
    return this.price === null ? Promise.reject(new Error('no price')) : Promise.resolve(this.price);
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
const feed = new FakeFeed();
const captured: Captured[] = [];

beforeAll(async () => {
  [env, broker] = await Promise.all([startPostgres(), startRabbit()]);
  const config = testConfig({ RABBITMQ_URL: broker.getAmqpUrl(), DATABASE_URL: env.url, GAME_BOTS_MIN: '0', GAME_BOTS_MAX: '0' });
  rabbit = new RabbitService(config);
  await rabbit.ready();
  rounds = new RoundsService(env.db, config, feed);
  outbox = new OutboxService(env.db, rabbit);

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
  await env.pool.query('TRUNCATE game.bets, game.rounds CASCADE');
  captured.length = 0;
  feed.price = null;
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
              to_char(closes_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS closes_iso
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

describe('game', () => {
  it('rejects a bet after locks_at and accepts one before it', async () => {
    await insertRound(101, -10, -0.5, 30);
    await expect(rounds.placeBet('alice', 'up', '10.00')).rejects.toBeInstanceOf(RoundClosedError);

    await insertRound(102, -1, 20, 50);
    const bet = await rounds.placeBet('alice', 'down', '10.00');
    expect(bet.betId).toMatch(/^g102-[0-9a-f-]{36}$/);
    expect(bet.roundId).toBe(102);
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

  it('cancels a round whose lock price did not arrive within the grace period', async () => {
    await insertRound(401, -50, -20, 10);
    await insertBets(401, [['alice', 'up', '10.00']]);
    await rounds.tick();
    expect(await round(401)).toMatchObject({ status: 'cancelled', cancel_reason: 'price_unavailable' });
  });
});
