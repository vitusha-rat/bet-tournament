import { ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { asc, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { toIso } from '../common/time.js';
import { DB, type Db } from '../db/db.module.js';
import { tournaments } from '../db/schema.js';
import { CATALOG_LOCK_KEY } from './catalog-lock.js';

const isoTime = z.iso.datetime({ offset: true });

export const createTournamentSchema = z
  .object({ name: z.string().trim().min(1).max(200), startsAt: isoTime, endsAt: isoTime })
  .refine((t) => new Date(t.endsAt) > new Date(t.startsAt), { message: 'endsAt must be after startsAt', path: ['endsAt'] });

export const updateTournamentSchema = z
  .object({ name: z.string().trim().min(1).max(200), startsAt: isoTime, endsAt: isoTime })
  .partial()
  .refine((t) => Object.keys(t).length > 0, 'nothing to update');

export type CreateTournament = z.infer<typeof createTournamentSchema>;
export type UpdateTournament = z.infer<typeof updateTournamentSchema>;
type Row = typeof tournaments.$inferSelect;

export interface TournamentView {
  id: string;
  name: string;
  startsAt: string;
  endsAt: string;
  status: 'upcoming' | 'running' | 'finished';
}

@Injectable()
export class TournamentsService {
  constructor(@Inject(DB) private readonly db: Db) {}

  async list(): Promise<TournamentView[]> {
    const rows = await this.db.select().from(tournaments).orderBy(desc(tournaments.startsAt), asc(tournaments.id));
    const now = new Date();
    return rows.map((r) => view(r, now));
  }

  async get(id: string): Promise<TournamentView> {
    const [row] = await this.db.select().from(tournaments).where(eq(tournaments.id, id));
    if (!row) throw new NotFoundException('Tournament not found');
    return view(row, new Date());
  }

  /** Window changes hold the exclusive catalog lock and check rules against the database clock. */
  create(input: CreateTournament): Promise<TournamentView> {
    return this.db.transaction(async (tx) => {
      const now = await lockCatalog(tx);
      if (new Date(input.startsAt) <= now) throw new ConflictException('startsAt must be in the future');
      const [row] = await tx.insert(tournaments).values({ name: input.name, startsAt: input.startsAt, endsAt: input.endsAt }).returning();
      return view(row!, now);
    });
  }

  update(id: string, patch: UpdateTournament): Promise<TournamentView> {
    return this.db.transaction(async (tx) => {
      const now = await lockCatalog(tx);
      const [current] = await tx.select().from(tournaments).where(eq(tournaments.id, id)).for('update');
      if (!current) throw new NotFoundException('Tournament not found');

      const startsAt = patch.startsAt ?? toIso(current.startsAt);
      const endsAt = patch.endsAt ?? toIso(current.endsAt);
      const status = view(current, now).status;
      const datesChanged = patch.startsAt !== undefined || patch.endsAt !== undefined;

      if (datesChanged && status === 'finished') throw new ConflictException('A finished tournament cannot change dates');
      if (status === 'running' && patch.startsAt !== undefined && !sameInstant(patch.startsAt, current.startsAt)) {
        throw new ConflictException('A running tournament cannot change startsAt');
      }
      if (status === 'running' && patch.endsAt !== undefined && new Date(patch.endsAt) <= new Date(toIso(current.endsAt))) {
        throw new ConflictException('A running tournament can only be extended');
      }
      if (status === 'upcoming' && patch.startsAt !== undefined && new Date(patch.startsAt) <= now) {
        throw new ConflictException('startsAt must be in the future');
      }
      if (new Date(endsAt) <= new Date(startsAt)) throw new ConflictException('endsAt must be after startsAt');

      const [row] = await tx
        .update(tournaments)
        .set({ name: patch.name, startsAt: patch.startsAt, endsAt: patch.endsAt, updatedAt: sql`clock_timestamp()` })
        .where(eq(tournaments.id, id))
        .returning();
      return view(row!, now);
    });
  }
}

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

async function lockCatalog(tx: Tx): Promise<Date> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(${CATALOG_LOCK_KEY})`);
  const { rows } = await tx.execute<{ now: string }>(sql`SELECT clock_timestamp()::text AS now`);
  return new Date(toIso(rows[0]!.now));
}

const sameInstant = (a: string, b: string) => new Date(a).getTime() === new Date(toIso(b)).getTime();

function view(row: Row, now: Date): TournamentView {
  const startsAt = toIso(row.startsAt);
  const endsAt = toIso(row.endsAt);
  const status = now < new Date(startsAt) ? 'upcoming' : now < new Date(endsAt) ? 'running' : 'finished';
  return { id: row.id, name: row.name, startsAt, endsAt, status };
}
