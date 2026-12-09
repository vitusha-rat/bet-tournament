import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { runMigrations } from '../src/db/migrate.js';
import { hostInfo, ms, upsertSection } from './lib/report.js';
import { summarize, type Summary } from './lib/stats.js';

const { values } = parseArgs({
  options: {
    'database-url': { type: 'string' },
    'bench-db': { type: 'string' },
    sizes: { type: 'string' },
    queries: { type: 'string' },
    report: { type: 'string' },
    keep: { type: 'boolean' },
  },
});
const adminUrl = values['database-url'] ?? process.env.DATABASE_URL;
if (!adminUrl) {
  console.error('--database-url (or DATABASE_URL) is required: a Postgres server where a separate database may be created');
  process.exit(2);
}
const benchDb = values['bench-db'] ?? 'bench_leaderboard';
// The database is dropped and recreated, so only a throwaway bench_* name is accepted.
if (!/^bench_[a-z0-9_]+$/.test(benchDb)) throw new Error(`--bench-db must match bench_[a-z0-9_]+, got ${benchDb}`);
const sizes = (values.sizes ?? '10000,100000,1000000').split(',').map(Number);
const queryCount = Number(values.queries ?? 200);
const WARMUP = 20;

// Copied from LeaderboardService.get, with the same parameters and ordering.
const TOP_SQL = `
  SELECT player_id, points FROM tournament_scores
  WHERE tournament_id = $1
  ORDER BY points DESC NULLS LAST, reached_at, player_id
  LIMIT 100`;
const EXISTS_SQL = 'SELECT 1 FROM tournaments WHERE id = $1';
const RANK_SQL = `
  SELECT m.points,
         1 + (SELECT count(*) FROM tournament_scores s
              WHERE s.tournament_id = m.tournament_id AND s.points > m.points)
           + (SELECT count(*) FROM tournament_scores s
              WHERE s.tournament_id = m.tournament_id AND s.points = m.points
                AND (s.reached_at, s.player_id) < (m.reached_at, m.player_id)) AS rank
  FROM tournament_scores m
  WHERE m.tournament_id = $1 AND m.player_id = $2`;
const NTH_SQL = `
  SELECT player_id FROM tournament_scores WHERE tournament_id = $1
  ORDER BY points DESC NULLS LAST, reached_at, player_id OFFSET $2 LIMIT 1`;

interface SizeResult {
  players: number;
  seedSeconds: number;
  distinctPoints: number;
  biggestTie: number;
  tableSize: string;
  indexSize: string;
  top: Summary;
  rank: { place: string; expectedRank: number; actualRank: number; stats: Summary }[];
  fullRequestLast: Summary;
  plan: string;
}

function urlFor(database: string): string {
  const url = new URL(adminUrl!);
  url.pathname = `/${database}`;
  return url.toString();
}

async function timeQueries(run: () => Promise<unknown>): Promise<Summary> {
  for (let i = 0; i < WARMUP; i++) await run();
  const samples: number[] = [];
  for (let i = 0; i < queryCount; i++) {
    const t0 = process.hrtime.bigint();
    await run();
    samples.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  return summarize(samples);
}

async function benchSize(client: pg.Client, players: number): Promise<SizeResult> {
  await client.query('TRUNCATE tournament_scores, tournaments CASCADE');
  const tournamentId = randomUUID();
  await client.query(`INSERT INTO tournaments (id, name, starts_at, ends_at) VALUES ($1, 'bench', now() - interval '2 hour', now() + interval '1 hour')`, [tournamentId]);

  const seedStart = Date.now();
  await client.query('SELECT setseed(0.42)');
  // power(random(), 4) piles most players onto low scores: 1 + floor(2000 * u^4) gives about 15% of players exactly 1 point.
  await client.query(
    `INSERT INTO tournament_scores (tournament_id, player_id, points, reached_at)
     SELECT $1, 'player-' || g, 1 + floor(power(random(), 4) * 2000)::bigint,
            timestamptz '2026-01-01 00:00:00+00' + random() * interval '1 hour'
     FROM generate_series(1, $2::int) g`,
    [tournamentId, players],
  );
  await client.query('VACUUM ANALYZE tournament_scores');
  const seedSeconds = (Date.now() - seedStart) / 1000;

  const { rows: ties } = await client.query<{ distinct: string; biggest: string }>(
    `SELECT count(*) AS distinct, max(c) AS biggest FROM (SELECT count(*) AS c FROM tournament_scores WHERE tournament_id = $1 GROUP BY points) t`,
    [tournamentId],
  );
  const { rows: sizesRows } = await client.query<{ table: string; index: string }>(
    `SELECT pg_size_pretty(pg_relation_size('tournament_scores')) AS table, pg_size_pretty(pg_relation_size('tournament_scores_rank_idx')) AS index`,
  );

  const nth = async (offset: number): Promise<string> => (await client.query<{ player_id: string }>(NTH_SQL, [tournamentId, offset])).rows[0]!.player_id;
  const places = [
    { place: 'первый', offset: 0 },
    { place: 'средний', offset: Math.floor(players / 2) },
    { place: 'последний', offset: players - 1 },
  ];

  const top = await timeQueries(() => client.query(TOP_SQL, [tournamentId]));
  const rank: SizeResult['rank'] = [];
  let lastPlayer = '';
  for (const { place, offset } of places) {
    const playerId = await nth(offset);
    if (offset === players - 1) lastPlayer = playerId;
    const actualRank = Number((await client.query<{ rank: string }>(RANK_SQL, [tournamentId, playerId])).rows[0]!.rank);
    const stats = await timeQueries(() => client.query(RANK_SQL, [tournamentId, playerId]));
    rank.push({ place, expectedRank: offset + 1, actualRank, stats });
  }

  // Whole GET /leaderboard path for the worst player: one read-only repeatable-read transaction, as in the service.
  const fullRequestLast = await timeQueries(async () => {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query(EXISTS_SQL, [tournamentId]);
    await client.query(TOP_SQL, [tournamentId]);
    await client.query(RANK_SQL, [tournamentId, lastPlayer]);
    await client.query('COMMIT');
  });

  const { rows: plan } = await client.query<{ 'QUERY PLAN': string }>(`EXPLAIN (ANALYZE, BUFFERS) ${RANK_SQL}`, [tournamentId, lastPlayer]);
  return {
    players,
    seedSeconds,
    distinctPoints: Number(ties[0]!.distinct),
    biggestTie: Number(ties[0]!.biggest),
    tableSize: sizesRows[0]!.table,
    indexSize: sizesRows[0]!.index,
    top,
    rank,
    fullRequestLast,
    plan: plan.map((r) => r['QUERY PLAN']).join('\n'),
  };
}

function markdown(results: SizeResult[], env: { server: string; docker: string }): string {
  const host = hostInfo();
  const n = (value: number) => value.toLocaleString('ru-RU');
  const row = (label: string, s: Summary) => `${label} | ${ms(s.p50)} | ${ms(s.p95)} | ${ms(s.p99)} |`;
  const lines: string[] = [
    '## Запросы лидерборда (`npm run bench:leaderboard`)',
    '',
    `Запуск ${new Date().toISOString().slice(0, 10)}. Железо: ${host.cpu}, ${host.cores} ядер, ${host.memoryGiB} ГиБ, Node ${host.node}. Postgres ${env.server} в Docker (${env.docker}), настройки по умолчанию (shared_buffers 128 МБ), доступ через localhost. Скрипт создаёт отдельную базу \`${benchDb}\` по настоящим миграциям и удаляет её в конце.`,
    '',
    `Данные: один турнир, \`points = 1 + floor(2000 * random()^4)\`, \`reached_at\` равномерно в пределах часа. Большинство игроков делят несколько низких результатов, то есть ничьих очень много. Каждый запрос выполняется ${queryCount} раз подряд на одном соединении после ${WARMUP} прогревочных; время в миллисекундах, считается на клиенте вместе с обращением к базе. SQL скопирован из \`LeaderboardService\`.`,
    '',
    '| Игроков | Разных результатов | Самая большая ничья | Таблица / индекс |',
    '|---|---|---|---|',
    ...results.map((r) => `| ${n(r.players)} | ${n(r.distinctPoints)} | ${n(r.biggestTie)} | ${r.tableSize} / ${r.indexSize} |`),
    '',
    '| Игроков | Запрос | p50, мс | p95, мс | p99, мс |',
    '|---|---|---|---|---|',
  ];
  for (const r of results) {
    lines.push(`| ${n(r.players)} | ${row('топ-100', r.top)}`);
    for (const k of r.rank) lines.push(`| ${n(r.players)} | ${row(`место: ${k.place} (${n(k.actualRank)}-е)`, k.stats)}`);
    lines.push(`| ${n(r.players)} | ${row('весь запрос для последнего игрока (транзакция: проверка турнира, топ-100, место)', r.fullRequestLast)}`);
  }
  lines.push('', 'Запрос места сверен с `ORDER BY ... OFFSET`: во всех строках выше он вернул ровно то место, которое ожидалось.', '');
  for (const r of results) {
    lines.push(`<details><summary>EXPLAIN (ANALYZE, BUFFERS), место последнего игрока, ${n(r.players)} игроков</summary>`, '', '```', r.plan, '```', '', '</details>', '');
  }
  return lines.join('\n');
}

async function main(): Promise<void> {
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${benchDb} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${benchDb}`);
  await runMigrations(urlFor(benchDb), resolve(process.cwd(), 'drizzle'));

  const client = new pg.Client({ connectionString: urlFor(benchDb) });
  await client.connect();
  const results: SizeResult[] = [];
  try {
    for (const players of sizes) {
      console.log(`seeding and measuring ${players.toLocaleString('en-US')} players ...`);
      const result = await benchSize(client, players);
      for (const k of result.rank) if (k.actualRank !== k.expectedRank) throw new Error(`rank query disagrees with ORDER BY at ${k.place}: ${k.actualRank} vs ${k.expectedRank}`);
      console.log(
        `  seed ${result.seedSeconds.toFixed(1)} s | ties: ${result.distinctPoints} distinct scores, largest group ${result.biggestTie} | top100 p50 ${ms(result.top.p50)} p95 ${ms(result.top.p95)} p99 ${ms(result.top.p99)} ms`,
      );
      for (const k of result.rank) console.log(`  rank ${k.place.padEnd(9)} (rank ${k.actualRank}) p50 ${ms(k.stats.p50)} p95 ${ms(k.stats.p95)} p99 ${ms(k.stats.p99)} ms`);
      console.log(`  whole request, last player: p50 ${ms(result.fullRequestLast.p50)} p95 ${ms(result.fullRequestLast.p95)} p99 ${ms(result.fullRequestLast.p99)} ms`);
      console.log(result.plan.split('\n').filter((l) => /Execution Time|Planning Time|Buffers|Index/.test(l)).slice(0, 8).map((l) => `    ${l.trim()}`).join('\n'));
      results.push(result);
    }
    const server = (await client.query<{ server_version: string }>('SHOW server_version')).rows[0]!.server_version;
    let docker = 'unknown';
    try {
      docker = execFileSync('docker', ['info', '--format', '{{.NCPU}} CPUs, {{.MemTotal}} bytes'], { encoding: 'utf8' }).trim();
      docker = docker.replace(/(\d+) bytes/, (_, b: string) => `${Math.round(Number(b) / 2 ** 30)} GiB`);
    } catch {
      /* docker not available: leave unknown */
    }
    const report = markdown(results, { server, docker });
    if (values.report) upsertSection(values.report, 'leaderboard', report);
    else console.log(`\n${report}`);
  } finally {
    await client.end();
    if (!values.keep) await admin.query(`DROP DATABASE IF EXISTS ${benchDb} WITH (FORCE)`);
    await admin.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack : error);
  process.exit(1);
});
