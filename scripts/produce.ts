import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
import { createTournament } from './lib/api.js';
import { parseRates } from './lib/oracle.js';
import { hostInfo, ms, upsertSection } from './lib/report.js';
import { runScenario } from './lib/scenario.js';
import { runStreamJob, type StreamJobOptions, type StreamJobResult } from './lib/stream-job.js';

const USAGE = `Usage: npm run produce -- <command> [options]

Commands
  tournament  create a tournament (starts in --starts-in seconds)
  scenario    fixed events with a known result, checked against the leaderboard and the DLQ (exit 0 or 1)
  random      seeded random stream into an existing tournament
  load        like random, with publisher confirms, throughput, latency and a final score check

Common options (env fallbacks in brackets)
  --api URL            service base URL                [API_URL, http://localhost:3000]
  --admin-key KEY      X-Admin-Key                     [ADMIN_API_KEY]
  --rabbit-url URL     AMQP URL                        [RABBITMQ_URL, amqp://guest:guest@localhost:5672]
  --database-url URL   Postgres, for waiting and checks [DATABASE_URL]
  --rates JSON         rates the service runs with     [RATES_TO_USD, {"USD":1,"EUR":1.08}]
  --timeout SEC        wait limit                      [120, load: 900]

tournament:  --name N --starts-in SEC (2) --duration-min MIN (60)
random/load: --tournament ID --count N --players M --dup-rate R --rollback-rate R --currencies USD,EUR
             --seed S --prefix P --batch N (1000) --rate EVENTS_PER_SEC --until ISO   (random only: --verify, needs --database-url)
load only:   --report FILE   write the result into a markdown report section`;

const common = {
  api: { type: 'string' },
  'admin-key': { type: 'string' },
  'rabbit-url': { type: 'string' },
  'database-url': { type: 'string' },
  rates: { type: 'string' },
  timeout: { type: 'string' },
} as const;

const stream = {
  tournament: { type: 'string' },
  count: { type: 'string' },
  players: { type: 'string' },
  'dup-rate': { type: 'string' },
  'rollback-rate': { type: 'string' },
  currencies: { type: 'string' },
  seed: { type: 'string' },
  prefix: { type: 'string' },
  batch: { type: 'string' },
  rate: { type: 'string' },
  until: { type: 'string' },
  verify: { type: 'boolean' },
  report: { type: 'string' },
} as const;

const log = (line: string) => console.log(line);

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

function num(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) fail(`--${name} must be a non-negative number`);
  return parsed;
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === 'help' || command === '--help') {
    console.log(USAGE);
    return;
  }
  const { values } = parseArgs({ args: rest, options: { ...common, ...stream, name: { type: 'string' }, 'starts-in': { type: 'string' }, 'duration-min': { type: 'string' } } });
  const api = (values.api ?? process.env.API_URL ?? 'http://localhost:3000').replace(/\/$/, '');
  const adminKey = values['admin-key'] ?? process.env.ADMIN_API_KEY ?? '';
  const rabbitUrl = values['rabbit-url'] ?? process.env.RABBITMQ_URL ?? 'amqp://guest:guest@localhost:5672';
  const databaseUrl = values['database-url'] ?? process.env.DATABASE_URL;
  const rates = parseRates(values.rates ?? process.env.RATES_TO_USD ?? '{"USD":1,"EUR":1.08}');

  switch (command) {
    case 'tournament': {
      if (!adminKey) fail('--admin-key is required');
      const t = await createTournament(
        api,
        adminKey,
        values.name ?? `produce ${new Date().toISOString()}`,
        num(values['starts-in'], 2, 'starts-in') * 1000,
        num(values['duration-min'], 60, 'duration-min') * 60_000,
      );
      log(`${t.id}  ${t.startsAt} .. ${t.endsAt}`);
      return;
    }
    case 'scenario': {
      if (!adminKey) fail('--admin-key is required');
      const ok = await runScenario({ api, adminKey, rabbitUrl, databaseUrl, rates, timeoutMs: num(values.timeout, 120, 'timeout') * 1000 }, log);
      process.exit(ok ? 0 : 1);
    }
    case 'random':
    case 'load': {
      const isLoad = command === 'load';
      if (!values.tournament) fail('--tournament is required (create one with: produce tournament)');
      if (isLoad && !databaseUrl) fail('load needs --database-url (or DATABASE_URL) to wait for the consumer');
      if (values.verify && !databaseUrl) fail('--verify needs --database-url');
      const seed = num(values.seed, 1, 'seed');
      const currencies = (values.currencies ?? 'USD,EUR').split(',').map((c) => c.trim()).filter(Boolean);
      for (const currency of currencies) if (!rates.has(currency)) fail(`no rate for ${currency} in --rates`);
      const options: StreamJobOptions = {
        api,
        rabbitUrl,
        databaseUrl: isLoad || values.verify ? databaseUrl : undefined,
        tournamentId: values.tournament,
        stream: {
          count: num(values.count, isLoad ? 100_000 : 1000, 'count'),
          players: Math.max(1, num(values.players, isLoad ? 10_000 : 100, 'players')),
          dupRate: num(values['dup-rate'], isLoad ? 0.05 : 0.1, 'dup-rate'),
          rollbackRate: num(values['rollback-rate'], isLoad ? 0.05 : 0.1, 'rollback-rate'),
          currencies,
          rates,
          seed,
          prefix: values.prefix ?? `${command}${seed}-${randomBytes(2).toString('hex')}-`,
        },
        untilMs: values.until ? new Date(values.until).getTime() : undefined,
        batchSize: Math.max(1, num(values.batch, values.rate ? Math.max(1, Math.floor(num(values.rate, 0, 'rate') / 10)) : 1000, 'batch')),
        rate: values.rate ? num(values.rate, 0, 'rate') : undefined,
        timeoutMs: num(values.timeout, isLoad ? 900 : 120, 'timeout') * 1000,
      };
      const result = await runStreamJob(options, log);
      const ok = printResult(options, result);
      if (isLoad && values.report) upsertSection(values.report, options.rate ? 'load-paced' : 'load', loadMarkdown(options, result));
      process.exit(ok ? 0 : 1);
    }
    default:
      fail(`unknown command "${command}"\n\n${USAGE}`);
  }
}

function printResult(options: StreamJobOptions, result: StreamJobResult): boolean {
  log(`publish: ${result.publishRate.toFixed(0)} events/s (confirms, batch ${options.batchSize}${options.rate ? `, paced at ${options.rate}/s` : ''}), unroutable ${result.unroutable}`);
  const v = result.verified;
  if (!v) return result.unroutable === 0;
  log(`end-to-end: ${v.endToEndRate.toFixed(0)} events/s, ${v.totalSeconds.toFixed(1)} s total, ${v.drainAfterPublishSeconds.toFixed(1)} s after the last confirm`);
  log(`latency publish -> bets row (${v.latency.n} samples, db clock skew ${v.clockSkewMs.toFixed(1)} ms removed): p50 ${ms(v.latency.p50)} ms, p95 ${ms(v.latency.p95)} ms, p99 ${ms(v.latency.p99)} ms, max ${ms(v.latency.max)} ms`);
  log(`players with points: expected ${v.playersExpected}, actual ${v.playersActual}; sum of points: expected ${v.sumExpected}, actual ${v.sumActual}`);
  for (const line of v.mismatches) log(`  mismatch ${line}`);
  if (v.timedOut) log(`  timed out before every bet reached the database`);
  const ok = !v.timedOut && v.mismatches.length === 0 && v.sumExpected === v.sumActual && result.unroutable === 0;
  log(ok ? 'CHECK PASS' : 'CHECK FAIL');
  return ok;
}

function loadMarkdown(options: StreamJobOptions, result: StreamJobResult): string {
  const v = result.verified!;
  const host = hostInfo();
  const s = options.stream;
  const pace = options.rate ? `, не быстрее ${options.rate} событий/с` : '';
  return `## Нагрузка: ${options.rate ? `продюсер держит ${options.rate} событий/с` : 'продюсер публикует без ограничения скорости'}

Запуск ${new Date().toISOString().slice(0, 10)}. Железо: ${host.cpu}, ${host.cores} ядер, ${host.memoryGiB} ГиБ, Node ${host.node}. Postgres и RabbitMQ в Docker на той же машине, один процесс приложения с ролями \`api,consumer\`.

| Параметр | Значение |
|---|---|
| Событий | ${result.expected.events} (${result.expected.betIds} разных betId, ${result.expected.rolledBack} откатов) |
| Игроков | ${s.players} |
| Доля дублей / откатов | ${s.dupRate} / ${s.rollbackRate} |
| Валюты | ${s.currencies.join(', ')} |
| Seed | ${s.seed} |
| Пачка публикации (подтверждения ждём после каждой пачки) | ${options.batchSize}${pace} |

| Результат | Значение |
|---|---|
| Скорость публикации | ${result.publishRate.toFixed(0)} событий/с |
| Сквозная скорость (от первой публикации до итогового состояния) | ${v.endToEndRate.toFixed(0)} событий/с, ${v.totalSeconds.toFixed(1)} с |
| Задержка от публикации до строки в bets, p50 / p95 / p99 | ${ms(v.latency.p50)} / ${ms(v.latency.p95)} / ${ms(v.latency.p99)} мс (${v.latency.n} замеров) |
| Очки игроков против эталона | ${v.mismatches.length === 0 ? 'совпали' : 'РАСХОЖДЕНИЕ'}; игроков с очками ${v.playersActual}, сумма ${v.sumActual} (ожидали ${v.sumExpected}) |`;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
