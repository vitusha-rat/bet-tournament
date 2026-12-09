import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { StartedRabbitMQContainer } from '@testcontainers/rabbitmq';
import amqplib from 'amqplib';
import { AppModule } from '../../src/app.module.js';
import { BETS_EXCHANGE, SCORING_DLQ } from '../../src/rabbit/topology.js';
import { insertTournament, startPostgres, startRabbit, testConfig, type PgEnv } from './env.js';

const ADMIN = 'test-admin-key-0123456789';
let pgEnv: PgEnv;
let rabbit: StartedRabbitMQContainer;
let app: INestApplication;
let base: string;
let amqp: amqplib.ChannelModel;
let ch: amqplib.ConfirmChannel;

beforeAll(async () => {
  [pgEnv, rabbit] = await Promise.all([startPostgres(), startRabbit()]);
  const config = testConfig({ DATABASE_URL: pgEnv.url, RABBITMQ_URL: rabbit.getAmqpUrl(), ROLES: 'api,consumer', ADMIN_API_KEY: ADMIN });
  app = await NestFactory.create(AppModule.forRoot(config), { logger: ['error', 'warn'] });
  app.enableShutdownHooks();
  await app.listen(0);
  base = await app.getUrl();
  amqp = await amqplib.connect(rabbit.getAmqpUrl());
  ch = await amqp.createConfirmChannel();
});

afterAll(async () => {
  await amqp?.close();
  await app?.close();
  await pgEnv?.pool.end();
  await Promise.all([pgEnv?.container.stop(), rabbit?.stop()]);
});

async function publish(routingKey: string, body: string): Promise<void> {
  ch.publish(BETS_EXCHANGE, routingKey, Buffer.from(body), { persistent: true });
  await ch.waitForConfirms();
}

async function eventually<T>(fn: () => Promise<T | undefined>, timeoutMs = 15_000): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value !== undefined) return value;
    if (Date.now() > until) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 200));
  }
}

async function dlqReasons(): Promise<string[]> {
  const reasons: string[] = [];
  for (;;) {
    const msg = await ch.get(SCORING_DLQ, { noAck: true });
    if (!msg) return reasons;
    reasons.push(String(msg.properties.headers?.['x-reject-reason'] ?? 'broker'));
  }
}

it('scores events from RabbitMQ and serves them on the leaderboard', async () => {
  const t = await insertTournament(pgEnv.pool, '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z');
  const event = { betId: 'q1', playerId: 'alice', currency: 'EUR', stake: 100, winAmount: 150.00, settledAt: '2026-01-10T10:00:00Z' };
  await publish('bet.settled', JSON.stringify(event));
  await publish('bet.settled', JSON.stringify(event));
  await publish('bet.settled', JSON.stringify({ ...event, betId: 'q2', playerId: 'bob', currency: 'USD', winAmount: '120' }));

  const board = await eventually(async () => {
    const res = await fetch(`${base}/tournaments/${t}/leaderboard`, { headers: { 'X-Player-Id': 'bob' } });
    const body = (await res.json()) as { top: { playerId: string; points: number }[]; me: unknown };
    return body.top.length === 2 ? body : undefined;
  });
  expect(board.top).toEqual([
    { rank: 1, playerId: 'alice', points: 54 },
    { rank: 2, playerId: 'bob', points: 20 },
  ]);
  expect(board.me).toEqual({ playerId: 'bob', points: 20, rank: 2 });

  await publish('bet.rollback', JSON.stringify({ betId: 'q1' }));
  await eventually(async () => {
    const res = await fetch(`${base}/tournaments/${t}/leaderboard`);
    const body = (await res.json()) as { top: unknown[] };
    return body.top.length === 1 ? true : undefined;
  });
});

it('dead-letters bad events with a reason', async () => {
  await publish('bet.settled', '{not json');
  await publish('bet.settled', JSON.stringify({ betId: 'bad', playerId: 'p', currency: 'USD', stake: -1, winAmount: 1, settledAt: '2026-01-10T10:00:00Z' }));
  await publish('bet.settled', JSON.stringify({ betId: 'q2', playerId: 'bob', currency: 'USD', stake: 100, winAmount: 999, settledAt: '2026-01-10T10:00:00Z' }));
  await publish('bet.settled', JSON.stringify({ betId: 'fx', playerId: 'p', currency: 'JPY', stake: 1, winAmount: 2, settledAt: '2026-01-10T10:00:00Z' }));

  const reasons: string[] = [];
  await eventually(async () => {
    reasons.push(...(await dlqReasons()));
    return reasons.length >= 4 ? true : undefined;
  });
  expect(reasons.sort()).toEqual(['invalid_json', 'invalid_payload', 'settled_conflict', 'unknown_currency']);
});

describe('tournaments API', () => {
  const post = (body: unknown, key?: string) =>
    fetch(`${base}/tournaments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(key ? { 'x-admin-key': key } : {}) },
      body: JSON.stringify(body),
    });
  const patch = (id: string, body: unknown) =>
    fetch(`${base}/tournaments/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-admin-key': ADMIN },
      body: JSON.stringify(body),
    });
  const inMs = (ms: number) => new Date(Date.now() + ms).toISOString();

  it('requires the admin key and refuses backdated tournaments', async () => {
    expect((await post({ name: 'x', startsAt: inMs(60_000), endsAt: inMs(120_000) })).status).toBe(401);
    expect((await post({ name: 'x', startsAt: inMs(60_000), endsAt: inMs(120_000) }, 'wrong-key')).status).toBe(401);
    expect((await post({ name: 'x', startsAt: inMs(-60_000), endsAt: inMs(120_000) }, ADMIN)).status).toBe(409);
    expect((await post({ name: 'x', startsAt: inMs(60_000), endsAt: inMs(30_000) }, ADMIN)).status).toBe(400);
  });

  it('lets a running tournament only be extended', async () => {
    const res = await post({ name: 'live', startsAt: inMs(300), endsAt: inMs(60_000) }, ADMIN);
    expect(res.status).toBe(201);
    const { id, endsAt } = (await res.json()) as { id: string; endsAt: string };
    await new Promise((r) => setTimeout(r, 500));

    expect((await patch(id, { endsAt: inMs(30_000) })).status).toBe(409);
    expect((await patch(id, { startsAt: inMs(10_000) })).status).toBe(409);
    const extended = await patch(id, { endsAt: inMs(3_600_000), name: 'live+' });
    expect(extended.status).toBe(200);
    const body = (await extended.json()) as { status: string; name: string; endsAt: string; startsAt: string };
    expect(body.status).toBe('running');
    expect(body.name).toBe('live+');
    expect(new Date(body.endsAt) > new Date(endsAt)).toBe(true);
  });
});
