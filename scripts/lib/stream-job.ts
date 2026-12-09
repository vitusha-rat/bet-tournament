import pg from 'pg';
import { getTournament } from './api.js';
import { openPublisher, type OutMessage } from './rabbit.js';
import { sleep, summarize, type Summary } from './stats.js';
import { generateStream, type Expected, type StreamOptions } from './stream.js';

export interface StreamJobOptions {
  api: string;
  rabbitUrl: string;
  databaseUrl?: string;
  tournamentId: string;
  stream: Omit<StreamOptions, 'fromMs' | 'toMs'>;
  /** Upper bound of settledAt; defaults to 2 s ago so the database clock is never behind the event. */
  untilMs?: number;
  batchSize: number;
  /** Events per second to hold; unset publishes as fast as the broker confirms. */
  rate?: number;
  timeoutMs: number;
}

export interface StreamJobResult {
  expected: Expected;
  publishSeconds: number;
  publishRate: number;
  unroutable: number;
  verified?: {
    totalSeconds: number;
    endToEndRate: number;
    drainAfterPublishSeconds: number;
    latency: Summary;
    clockSkewMs: number;
    playersExpected: number;
    playersActual: number;
    mismatches: string[];
    sumExpected: number;
    sumActual: number;
    /** Not every bet reached the database before the timeout; matching points alone would hide lost zero-point bets. */
    timedOut: boolean;
  };
}

const SAMPLES = 2000;

export async function runStreamJob(opts: StreamJobOptions, log: (line: string) => void): Promise<StreamJobResult> {
  const tournament = await getTournament(opts.api, opts.tournamentId);
  const fromMs = new Date(tournament.startsAt).getTime();
  const usableAt = fromMs + 10_000;
  if (opts.untilMs === undefined && Date.now() < usableAt) {
    if (usableAt - Date.now() > 30_000) throw new Error(`tournament ${tournament.id} starts ${tournament.startsAt}, too far to wait`);
    log(`waiting ${((usableAt - Date.now()) / 1000).toFixed(1)} s for the tournament window to open`);
    await sleep(usableAt - Date.now());
  }
  const toMs = Math.min(new Date(tournament.endsAt).getTime(), opts.untilMs ?? Date.now() - 2000);
  if (toMs - fromMs < 1000) throw new Error(`tournament ${tournament.id} (${tournament.status}) has no usable window yet: ${tournament.startsAt}..${tournament.endsAt}`);
  log(`tournament ${tournament.id}, settledAt window ${new Date(fromMs).toISOString()} .. ${new Date(toMs).toISOString()}`);

  const pool = opts.databaseUrl ? new pg.Pool({ connectionString: opts.databaseUrl, max: 2 }) : undefined;
  const skewMs = pool ? await measureClockSkew(pool) : 0;

  const stream = generateStream({ ...opts.stream, fromMs, toMs });
  const sampleEvery = Math.max(1, Math.floor(opts.stream.count / SAMPLES));
  const publishedAt = new Map<string, number>();
  const publisher = await openPublisher(opts.rabbitUrl);
  const startedAt = Date.now();
  let firstSettled = 0;
  let sent = 0;
  let batch: (OutMessage & { betId: string; isFirstSettled: boolean })[] = [];

  const flush = async (): Promise<void> => {
    if (batch.length === 0) return;
    const current = batch;
    batch = [];
    await publisher.publishBatch(current, (index, at) => {
      const message = current[index]!;
      if (message.isFirstSettled && firstSettled++ % sampleEvery === 0) publishedAt.set(message.betId, at);
    });
    sent += current.length;
    if (opts.rate) {
      const due = startedAt + (sent / opts.rate) * 1000;
      if (due > Date.now()) await sleep(due - Date.now());
    }
  };
  for (const message of stream.messages) {
    batch.push(message);
    if (batch.length >= opts.batchSize) await flush();
  }
  await flush();
  const publishedMs = Date.now() - startedAt;
  const unroutable = publisher.unroutable;
  await publisher.close();

  const expected = stream.expected();
  const publishSeconds = publishedMs / 1000;
  const result: StreamJobResult = { expected, publishSeconds, publishRate: expected.events / publishSeconds, unroutable };
  log(`published ${expected.events} events (${expected.betIds} betIds, ${expected.rolledBack} rolled back) in ${publishSeconds.toFixed(2)} s`);
  if (!pool) return result;

  try {
    const prefix = opts.stream.prefix;
    let actual = new Map<string, number>();
    const deadline = startedAt + opts.timeoutMs;
    let doneAt = 0;
    while (Date.now() < deadline) {
      const { rows } = await pool.query<{ total: number; rolled: number }>(
        `SELECT count(*)::int AS total, count(*) FILTER (WHERE status = 'rolled_back')::int AS rolled
         FROM bets WHERE starts_with(bet_id, $1)`,
        [prefix],
      );
      const row = rows[0]!;
      if (row.total >= expected.betIds && row.rolled >= expected.rolledBack) {
        actual = await readScores(pool, opts.tournamentId, prefix);
        if (diff(expected.points, actual).length === 0) {
          doneAt = Date.now();
          break;
        }
      }
      await sleep(250);
    }
    // A check that started before the deadline but finished after it is still too late.
    const timedOut = doneAt === 0 || doneAt > deadline;
    if (timedOut) {
      doneAt = Date.now();
      actual = await readScores(pool, opts.tournamentId, prefix);
    }
    const totalSeconds = (doneAt - startedAt) / 1000;

    const { rows: stamps } = await pool.query<{ bet_id: string; at: string }>(
      `SELECT bet_id, extract(epoch FROM created_at) * 1000 AS at FROM bets WHERE bet_id = ANY($1)`,
      [[...publishedAt.keys()]],
    );
    const latencies = stamps.map((r) => Number(r.at) - skewMs - publishedAt.get(r.bet_id)!);
    result.verified = {
      totalSeconds,
      endToEndRate: expected.events / totalSeconds,
      drainAfterPublishSeconds: Math.max(0, totalSeconds - publishSeconds),
      latency: summarize(latencies),
      clockSkewMs: skewMs,
      playersExpected: expected.points.size,
      playersActual: actual.size,
      mismatches: diff(expected.points, actual).slice(0, 10),
      sumExpected: expected.totalPoints,
      sumActual: [...actual.values()].reduce((a, b) => a + b, 0),
      timedOut,
    };
    return result;
  } finally {
    await pool.end();
  }
}

async function readScores(pool: pg.Pool, tournamentId: string, prefix: string): Promise<Map<string, number>> {
  const { rows } = await pool.query<{ player_id: string; points: string }>(
    'SELECT player_id, points FROM tournament_scores WHERE tournament_id = $1 AND starts_with(player_id, $2)',
    [tournamentId, prefix],
  );
  return new Map(rows.map((r) => [r.player_id, Number(r.points)]));
}

function diff(expected: Map<string, number>, actual: Map<string, number>): string[] {
  const problems: string[] = [];
  for (const [player, points] of expected) {
    if (actual.get(player) !== points) problems.push(`${player}: expected ${points}, got ${actual.get(player) ?? 'none'}`);
  }
  for (const player of actual.keys()) if (!expected.has(player)) problems.push(`${player}: unexpected row`);
  return problems;
}

/** Database clock minus local clock, estimated at the midpoint of one round trip. */
async function measureClockSkew(pool: pg.Pool): Promise<number> {
  let best = { rtt: Infinity, skew: 0 };
  for (let i = 0; i < 5; i++) {
    const t0 = Date.now();
    const { rows } = await pool.query<{ at: string }>('SELECT extract(epoch FROM clock_timestamp()) * 1000 AS at');
    const t1 = Date.now();
    if (t1 - t0 < best.rtt) best = { rtt: t1 - t0, skew: Number(rows[0]!.at) - (t0 + t1) / 2 };
  }
  return best.skew;
}
