import { Global, Inject, Logger, Module, OnApplicationShutdown } from '@nestjs/common';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import * as schema from './schema.js';

export type Db = NodePgDatabase<typeof schema>;
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
export const DB = Symbol('DB');
const PG_POOL = Symbol('PG_POOL');

@Global()
@Module({
  providers: [
    {
      provide: PG_POOL,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) => {
        // Bounded waits: a stuck query or a dead connection fails the request instead of holding a pool slot forever.
        const pool = new pg.Pool({
          connectionString: config.DATABASE_URL,
          max: config.DB_POOL_SIZE,
          connectionTimeoutMillis: 5_000,
          keepAlive: true,
          keepAliveInitialDelayMillis: 10_000,
          statement_timeout: 30_000,
          idle_in_transaction_session_timeout: 60_000,
        });
        // An idle client dropped by the server emits 'error' on the pool; unhandled, it would crash the process.
        pool.on('error', (error) => new Logger('Postgres').warn(`Idle client error: ${error.message}`));
        // pg-pool listens only while a client is idle; a checked-out client that loses its socket between two
        // statements of a transaction emits 'error' with no listener. The transaction itself fails on its next query.
        pool.on('connect', (client) => client.on('error', (error) => new Logger('Postgres').warn(`Client error: ${error.message}`)));
        return pool;
      },
    },
    { provide: DB, inject: [PG_POOL], useFactory: (pool: pg.Pool): Db => drizzle(pool, { schema }) },
  ],
  exports: [DB],
})
export class DbModule implements OnApplicationShutdown {
  constructor(@Inject(PG_POOL) private readonly pool: pg.Pool) {}

  async onApplicationShutdown(): Promise<void> {
    await this.pool.end();
  }
}
