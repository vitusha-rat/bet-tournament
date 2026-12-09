import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { RabbitMQContainer, type StartedRabbitMQContainer } from '@testcontainers/rabbitmq';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { loadConfig, type AppConfig } from '../../src/config/config.js';
import { runMigrations } from '../../src/db/migrate.js';
import * as schema from '../../src/db/schema.js';
import type { Db } from '../../src/db/db.module.js';

export interface PgEnv {
  container: StartedPostgreSqlContainer;
  pool: pg.Pool;
  db: Db;
  url: string;
}

export async function startPostgres(): Promise<PgEnv> {
  const container = await new PostgreSqlContainer('postgres:18.7-alpine').start();
  const url = container.getConnectionUri();
  await runMigrations(url);
  const pool = new pg.Pool({ connectionString: url, max: 20 });
  return { container, pool, db: drizzle(pool, { schema }), url };
}

export function startRabbit(): Promise<StartedRabbitMQContainer> {
  return new RabbitMQContainer('rabbitmq:4.3.8-management-alpine').start();
}

export function testConfig(overrides: Record<string, string>): AppConfig {
  return loadConfig({
    ADMIN_API_KEY: 'test-admin-key-0123456789',
    RATES_TO_USD: '{"USD":1,"EUR":1.08}',
    RABBITMQ_URL: 'amqp://unused',
    DATABASE_URL: 'postgres://unused',
    ...overrides,
  });
}

export async function insertTournament(pool: pg.Pool, startsAt: string, endsAt: string, name = 't'): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    'INSERT INTO tournaments (name, starts_at, ends_at) VALUES ($1, $2, $3) RETURNING id',
    [name, startsAt, endsAt],
  );
  return rows[0]!.id;
}
