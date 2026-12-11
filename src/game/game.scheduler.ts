import { BeforeApplicationShutdown, Inject, Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { DB, type Db } from '../db/db.module.js';
import { TournamentsService } from '../tournaments/tournaments.service.js';
import { DEMO_TOURNAMENT_LOCK_KEY, DEMO_TOURNAMENT_NAME } from './demo-tournament.js';
import { OutboxService } from './outbox.service.js';
import { RoundsService } from './rounds.service.js';

const TICK_MS = 1_000;
const OUTBOX_MS = 2_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** Runs the round ticker, the outbox loop and the hourly demo tournament check; each loop never overlaps itself. */
@Injectable()
export class GameScheduler implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly logger = new Logger(GameScheduler.name);
  private readonly timers: NodeJS.Timeout[] = [];
  private readonly running = new Map<string, Promise<unknown>>();

  constructor(
    private readonly rounds: RoundsService,
    private readonly outbox: OutboxService,
    private readonly tournaments: TournamentsService,
    @Inject(DB) private readonly db: Db,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.ensureDemoTournament().catch((error: Error) => this.logger.error(`Demo tournament: ${error.message}`));
    this.loop('tick', TICK_MS, () => this.rounds.tick());
    this.loop('outbox', OUTBOX_MS, () => this.outbox.publishPending());
    this.loop('tournament', HOUR_MS, () => this.ensureDemoTournament(), false);
  }

  async beforeApplicationShutdown(): Promise<void> {
    for (const timer of this.timers) clearInterval(timer);
    await Promise.allSettled([...this.running.values()]);
  }

  /**
   * Touches only the tournament named DEMO_TOURNAMENT_NAME: creates it if none runs or is upcoming, extends it if it ends within a day.
   * Two game replicas starting together would both find none, so the check and the change run under one lock.
   */
  ensureDemoTournament(): Promise<void> {
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${DEMO_TOURNAMENT_LOCK_KEY})`);
      const demo = (await this.tournaments.list()).filter((t) => t.name === DEMO_TOURNAMENT_NAME);
      const running = demo.filter((t) => t.status === 'running').sort((a, b) => b.endsAt.localeCompare(a.endsAt))[0];
      if (!running && !demo.some((t) => t.status === 'upcoming')) {
        const startsAt = new Date(Date.now() + 2_000);
        const created = await this.tournaments.create({
          name: DEMO_TOURNAMENT_NAME,
          startsAt: startsAt.toISOString(),
          endsAt: new Date(startsAt.getTime() + 7 * DAY_MS).toISOString(),
        });
        this.logger.log(`Created demo tournament ${created.id}`);
        return;
      }
      if (running && new Date(running.endsAt).getTime() - Date.now() < DAY_MS) {
        await this.tournaments.update(running.id, { endsAt: new Date(Date.now() + 7 * DAY_MS).toISOString() });
        this.logger.log(`Extended demo tournament ${running.id} by 7 days`);
      }
    });
  }

  private loop(name: string, everyMs: number, step: () => Promise<unknown>, immediately = true): void {
    const run = () => {
      if (this.running.has(name)) return;
      const work = step()
        .catch((error: Error) => this.logger.error(`${name} failed: ${error.message}`))
        .finally(() => this.running.delete(name));
      this.running.set(name, work);
    };
    if (immediately) run();
    this.timers.push(setInterval(run, everyMs));
  }
}
