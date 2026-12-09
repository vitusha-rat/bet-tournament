import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { asc, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { isoTimestamp, isoUtc } from '../common/time.js';
import { DB, type Db, type Tx } from '../db/db.module.js';
import { tournaments } from '../db/schema.js';
import { CATALOG_LOCK_KEY } from './catalog-lock.js';

const name = z.string().trim().min(1).max(200);

export const createTournamentSchema = z.object({ name, startsAt: isoTimestamp, endsAt: isoTimestamp });

export const updateTournamentSchema = z
  .object({ name, startsAt: isoTimestamp, endsAt: isoTimestamp })
  .partial()
  .refine((t) => Object.keys(t).length > 0, 'nothing to update');

export type CreateTournament = z.infer<typeof createTournamentSchema>;
export type UpdateTournament = z.infer<typeof updateTournamentSchema>;
export type TournamentStatus = 'upcoming' | 'running' | 'finished';

export interface TournamentView {
  id: string;
  name: string;
  startsAt: string;
  endsAt: string;
  status: TournamentStatus;
}

/** Dates and status are rendered and compared in Postgres, so microseconds survive. */
const viewColumns = {
  id: tournaments.id,
  name: tournaments.name,
  startsAt: isoUtc(tournaments.startsAt),
  endsAt: isoUtc(tournaments.endsAt),
  status: sql<TournamentStatus>`CASE WHEN clock_timestamp() < ${tournaments.startsAt} THEN 'upcoming'
    WHEN clock_timestamp() < ${tournaments.endsAt} THEN 'running' ELSE 'finished' END`,
};

interface UpdateRules extends Record<string, unknown> {
  status: TournamentStatus;
  start_kept: boolean;
  start_future: boolean;
  extends: boolean;
  ordered: boolean;
}

@Injectable()
export class TournamentsService {
  constructor(@Inject(DB) private readonly db: Db) {}

  list(): Promise<TournamentView[]> {
    return this.db.select(viewColumns).from(tournaments).orderBy(desc(tournaments.startsAt), asc(tournaments.id));
  }

  async get(id: string): Promise<TournamentView> {
    return (await this.find(this.db, id)) ?? notFound();
  }

  /** Window changes hold the exclusive catalog lock and check rules against the database clock. */
  create(input: CreateTournament): Promise<TournamentView> {
    return this.db.transaction(async (tx) => {
      await lockCatalog(tx);
      const { rows } = await tx.execute<{ future: boolean; ordered: boolean }>(sql`
        SELECT ${input.startsAt}::timestamptz > clock_timestamp() AS future,
               ${input.endsAt}::timestamptz > ${input.startsAt}::timestamptz AS ordered`);
      if (!rows[0]!.ordered) throw new BadRequestException('endsAt must be after startsAt');
      if (!rows[0]!.future) throw new ConflictException('startsAt must be in the future');
      const [row] = await tx.insert(tournaments).values(input).returning({ id: tournaments.id });
      return (await this.find(tx, row!.id))!;
    });
  }

  update(id: string, patch: UpdateTournament): Promise<TournamentView> {
    return this.db.transaction(async (tx) => {
      await lockCatalog(tx);
      const startsAt = patch.startsAt ?? null;
      const endsAt = patch.endsAt ?? null;
      const { rows } = await tx.execute<UpdateRules>(sql`
        SELECT ${viewColumns.status} AS status,
               coalesce(${startsAt}::timestamptz = starts_at, true) AS start_kept,
               coalesce(${startsAt}::timestamptz > clock_timestamp(), true) AS start_future,
               coalesce(${endsAt}::timestamptz > ends_at, true) AS extends,
               coalesce(${endsAt}::timestamptz, ends_at) > coalesce(${startsAt}::timestamptz, starts_at) AS ordered
        FROM tournaments WHERE id = ${id}
        FOR UPDATE`);
      const rules = rows[0] ?? notFound();
      const datesChanged = startsAt !== null || endsAt !== null;

      if (datesChanged && rules.status === 'finished') throw new ConflictException('A finished tournament cannot change dates');
      if (rules.status === 'running' && !rules.start_kept) throw new ConflictException('A running tournament cannot change startsAt');
      if (rules.status === 'running' && !rules.extends) throw new ConflictException('A running tournament can only be extended');
      if (rules.status === 'upcoming' && !rules.start_future) throw new ConflictException('startsAt must be in the future');
      if (!rules.ordered) throw new BadRequestException('endsAt must be after startsAt');

      await tx
        .update(tournaments)
        .set({ name: patch.name, startsAt: patch.startsAt, endsAt: patch.endsAt, updatedAt: sql`clock_timestamp()` })
        .where(eq(tournaments.id, id));
      return (await this.find(tx, id))!;
    });
  }

  private async find(db: Db | Tx, id: string): Promise<TournamentView | undefined> {
    const [row] = await db.select(viewColumns).from(tournaments).where(eq(tournaments.id, id));
    return row;
  }
}

async function lockCatalog(tx: Tx): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(${CATALOG_LOCK_KEY})`);
}

function notFound(): never {
  throw new NotFoundException('Tournament not found');
}
