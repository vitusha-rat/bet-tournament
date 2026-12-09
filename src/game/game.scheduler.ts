import { BeforeApplicationShutdown, Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { TournamentsService } from '../tournaments/tournaments.service.js';
import { OutboxService } from './outbox.service.js';
import { RoundsService } from './rounds.service.js';

const TICK_MS = 1_000;
const OUTBOX_MS = 2_000;
const DAY_MS = 86_400_000;
export const DEMO_TOURNAMENT_NAME = 'Демо-турнир';

/** Runs the round ticker and the outbox loop; each loop never overlaps itself. */
@Injectable()
export class GameScheduler implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly logger = new Logger(GameScheduler.name);
  private readonly timers: NodeJS.Timeout[] = [];
  private readonly running = new Map<string, Promise<unknown>>();

  constructor(
    private readonly rounds: RoundsService,
    private readonly outbox: OutboxService,
    private readonly tournaments: TournamentsService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.ensureDemoTournament().catch((error: Error) => this.logger.error(`Demo tournament: ${error.message}`));
    this.loop('tick', TICK_MS, () => this.rounds.tick());
    this.loop('outbox', OUTBOX_MS, () => this.outbox.publishPending());
  }

  async beforeApplicationShutdown(): Promise<void> {
    for (const timer of this.timers) clearInterval(timer);
    await Promise.allSettled([...this.running.values()]);
  }

  /** Keeps one demo tournament running: creates it if nothing is running or upcoming, extends it if it ends within a day. */
  async ensureDemoTournament(): Promise<void> {
    const all = await this.tournaments.list();
    const running = all.filter((t) => t.status === 'running').sort((a, b) => b.endsAt.localeCompare(a.endsAt))[0];
    if (!running && !all.some((t) => t.status === 'upcoming')) {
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
      this.logger.log(`Extended tournament ${running.id} by 7 days`);
    }
  }

  private loop(name: string, everyMs: number, step: () => Promise<unknown>): void {
    const run = () => {
      if (this.running.has(name)) return;
      const work = step()
        .catch((error: Error) => this.logger.error(`${name} failed: ${error.message}`))
        .finally(() => this.running.delete(name));
      this.running.set(name, work);
    };
    run();
    this.timers.push(setInterval(run, everyMs));
  }
}
