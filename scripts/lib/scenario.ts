import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { createTournament, getLeaderboard, getTournament } from './api.js';
import { expectedPoints } from './oracle.js';
import { collectDeadLetters, openPublisher, queueDepth, type OutMessage } from './rabbit.js';
import { sleep, waitUntil } from './stats.js';

export interface ScenarioOptions {
  api: string;
  adminKey: string;
  rabbitUrl: string;
  databaseUrl?: string;
  rates: Map<string, string>;
  timeoutMs: number;
}

interface Bet {
  who: string;
  currency: string;
  stake: string;
  win: string;
  offsetMs: number;
}

const WINDOW_MS = 3_600_000;
const START_IN_MS = 2_000;

/** Fixed bets. Expected points are computed from the scoring rule in the oracle, ranks are written out by hand below. */
const BETS: Record<string, Bet> = {
  alice: { who: 'alice', currency: 'USD', stake: '100', win: '250', offsetMs: 100 },
  bob: { who: 'bob', currency: 'EUR', stake: '100', win: '150', offsetMs: 200 },
  carol: { who: 'carol', currency: 'USD', stake: '10', win: '0', offsetMs: 120 },
  dave: { who: 'dave', currency: 'USD', stake: '50', win: '50', offsetMs: 130 },
  erin: { who: 'erin', currency: 'USD', stake: '20', win: '32.70', offsetMs: 300 },
  kate: { who: 'kate', currency: 'USD', stake: '20', win: '32.70', offsetMs: 300 },
  ivan: { who: 'ivan', currency: 'EUR', stake: '10', win: '60', offsetMs: 400 },
  frank: { who: 'frank', currency: 'USD', stake: '100', win: '300', offsetMs: 150 },
  heidi: { who: 'heidi', currency: 'USD', stake: '100', win: '180', offsetMs: 350 },
};

/** Final table by hand: points and place (null = not on the board). */
const FINAL: Record<string, { points: number; rank: number | null; why: string }> = {
  alice: { points: 150, rank: 1, why: '250-100 USD' },
  bob: { points: 54, rank: 2, why: '(150-100) EUR x 1.08; conflicting duplicate ignored' },
  ivan: { points: 54, rank: 3, why: 'same points as bob, reached later' },
  erin: { points: 12, rank: 4, why: '12.70 USD floored' },
  kate: { points: 12, rank: 5, why: 'same points and time as erin, playerId decides' },
  carol: { points: 0, rank: null, why: 'loss' },
  dave: { points: 0, rank: null, why: 'refund, win = stake' },
  frank: { points: 0, rank: null, why: 'settled 200, then rolled back' },
  heidi: { points: 0, rank: null, why: 'rollback arrived first, late settled rejected' },
};

const EXPECTED_DEAD_LETTERS: Record<string, number> = {
  invalid_json: 1,
  invalid_payload: 1,
  unknown_event_type: 1,
  unknown_currency: 1,
  settled_conflict: 1,
  settled_after_rollback: 1,
};

export async function runScenario(opts: ScenarioOptions, log: (line: string) => void): Promise<boolean> {
  const runId = `sc${randomBytes(3).toString('hex')}`;
  const prefix = `${runId}-`;
  const player = (name: string) => `${prefix}${name}`;
  const betId = (name: string) => `${prefix}bet-${name}`;
  const problems: string[] = [];

  for (const [name, bet] of Object.entries(BETS)) {
    const rate = opts.rates.get(bet.currency)!;
    const expected = expectedPoints(bet.stake, bet.win, rate);
    const final = FINAL[name]!;
    if (final.points !== 0 && final.points !== expected) throw new Error(`scenario table is inconsistent for ${name}: ${expected} vs ${final.points}`);
  }

  const tournament = await createTournament(opts.api, opts.adminKey, `scenario ${runId}`, START_IN_MS, WINDOW_MS);
  const startsMs = new Date(tournament.startsAt).getTime();
  log(`tournament ${tournament.id} starts ${tournament.startsAt}`);
  await waitUntil('tournament start', 15_000, async () => {
    const view = await getTournament(opts.api, tournament.id);
    return view.status === 'running' && Date.now() > startsMs + 1000 ? true : undefined;
  }, 100);

  const settled = (name: string, patch: Partial<Record<string, unknown>> = {}): OutMessage => {
    const bet = BETS[name]!;
    return {
      routingKey: 'bet.settled',
      body: Buffer.from(
        JSON.stringify({
          betId: betId(name),
          playerId: player(bet.who),
          currency: bet.currency,
          stake: bet.stake,
          winAmount: bet.win,
          settledAt: new Date(startsMs + bet.offsetMs).toISOString(),
          ...patch,
        }),
      ),
    };
  };
  const rollback = (name: string): OutMessage => ({ routingKey: 'bet.rollback', body: Buffer.from(JSON.stringify({ betId: betId(name) })) });

  const publisher = await openPublisher(opts.rabbitUrl);
  const pool = opts.databaseUrl ? new pg.Pool({ connectionString: opts.databaseUrl, max: 2 }) : undefined;
  try {
    log('phase 1: settled events, junk');
    await publisher.publishBatch([
      settled('alice'),
      settled('bob'),
      settled('carol'),
      settled('dave'),
      settled('erin'),
      settled('kate'),
      settled('ivan'),
      settled('frank'),
      settled('alice', { betId: betId('ghost'), playerId: player('ghost'), currency: 'ZZZ' }),
      settled('alice', { betId: betId('negative'), playerId: player('negative'), stake: '-5' }),
      { routingKey: 'bet.settled', body: Buffer.from(`{"betId": "${betId('broken')}", "playerId": `) },
      { routingKey: 'bet.cancelled', body: Buffer.from(JSON.stringify({ betId: betId('foo') })) },
    ]);
    await publisher.sendToQueue(Buffer.from(JSON.stringify({ betId: betId('direct') })));
    const phase1: [string, number][] = [['frank', 200], ['alice', 150], ['bob', 54], ['ivan', 54], ['erin', 12], ['kate', 12]];
    await waitBoard(opts, tournament.id, prefix, phase1.map(([name, points]) => [player(name), points]), 'phase 1');

    log('phase 2: duplicates, conflict, rollbacks');
    await publisher.publishBatch([
      settled('alice'),
      settled('bob', { winAmount: '200' }),
      rollback('frank'),
      rollback('frank'),
      rollback('heidi'),
    ]);
    await waitTombstone(pool, betId('heidi'), opts.rabbitUrl);
    await publisher.publishBatch([settled('heidi')]);

    const finalTop = Object.entries(FINAL)
      .filter(([, f]) => f.rank !== null)
      .sort((a, b) => a[1].rank! - b[1].rank!)
      .map(([name, f]) => [player(name), f.points] as [string, number]);
    await waitBoard(opts, tournament.id, prefix, finalTop, 'phase 2');

    // With ROLES including game, demo players score in the same tournament: then only the order of our players is exact.
    // Any of the reads below may be the first to see them, so the mode is chosen after all of them.
    const board = await getLeaderboard(opts.api, tournament.id);
    const ordered = Object.entries(FINAL).sort((a, b) => (a[1].rank ?? Infinity) - (b[1].rank ?? Infinity));
    const views = [];
    for (const [name] of ordered) views.push(await getLeaderboard(opts.api, tournament.id, player(name)));
    const shared = [board, ...views].some((view) => view.top.some((e) => !e.playerId.startsWith(prefix)));
    if (shared) log('the tournament also has demo game players: ranks are checked as an order, not as numbers');
    const rows: string[][] = [['player', 'exp pts', 'got pts', 'exp rank', 'got rank', 'ok']];
    let previousRank = 0;
    for (const [i, [name, final]] of ordered.entries()) {
      const me = views[i]!.me;
      const gotPoints = me?.points ?? -1;
      const gotRank = me?.rank ?? null;
      const rankOk =
        final.rank === null || gotRank === null ? gotRank === final.rank : shared ? gotRank > previousRank : gotRank === final.rank;
      if (gotRank !== null) previousRank = gotRank;
      const ok = gotPoints === final.points && rankOk;
      if (!ok) problems.push(`${name}: expected ${final.points} pts / rank ${final.rank}, got ${gotPoints} / ${gotRank}`);
      rows.push([name, String(final.points), String(gotPoints), String(final.rank ?? '-'), String(gotRank ?? '-'), ok ? 'ok' : 'FAIL']);
    }
    const topNames = board.top.map((e) => e.playerId).filter((id) => id.startsWith(prefix));
    if (topNames.length !== finalTop.length || !finalTop.every(([id], i) => topNames[i] === id)) {
      problems.push(`top differs: expected ${finalTop.map(([id]) => id).join(',')}, got ${topNames.join(',')}`);
    }
    log(`\nLeaderboard (X-Player-Id per player)\n${table(rows)}`);

    const expectedTotal = Object.values(EXPECTED_DEAD_LETTERS).reduce((a, b) => a + b, 0);
    const letters = await collectDeadLetters(opts.rabbitUrl, prefix, expectedTotal, opts.timeoutMs);
    const got: Record<string, number> = {};
    for (const letter of letters) got[letter.reason] = (got[letter.reason] ?? 0) + 1;
    const dlqRows: string[][] = [['x-reject-reason', 'expected', 'got', 'ok']];
    for (const reason of new Set([...Object.keys(EXPECTED_DEAD_LETTERS), ...Object.keys(got)])) {
      const want = EXPECTED_DEAD_LETTERS[reason] ?? 0;
      const have = got[reason] ?? 0;
      if (want !== have) problems.push(`DLQ ${reason}: expected ${want}, got ${have}`);
      dlqRows.push([reason, String(want), String(have), want === have ? 'ok' : 'FAIL']);
    }
    log(`\nDead letters of this run\n${table(dlqRows)}`);

    if (publisher.unroutable !== 1) problems.push(`unroutable bet.cancelled: expected 1 basic.return, got ${publisher.unroutable}`);
    log(`\nbet.cancelled published to exchange "bets": ${publisher.unroutable} unroutable (the queue is bound to bet.settled and bet.rollback only)`);
  } finally {
    await publisher.close();
    await pool?.end();
  }

  if (problems.length > 0) {
    log(`\nFAIL\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    return false;
  }
  log('\nPASS');
  return true;
}

async function waitBoard(opts: ScenarioOptions, tournamentId: string, prefix: string, expected: [string, number][], phase: string): Promise<void> {
  let last = '';
  try {
    await waitUntil(`leaderboard after ${phase}`, opts.timeoutMs, async () => {
      const board = await getLeaderboard(opts.api, tournamentId);
      const mine = board.top.filter((e) => e.playerId.startsWith(prefix)).map((e) => [e.playerId, e.points] as const);
      last = JSON.stringify(mine);
      return mine.length === expected.length && mine.every(([id, pts], i) => id === expected[i]![0] && pts === expected[i]![1]) ? true : undefined;
    });
  } catch (error) {
    throw new Error(`${(error as Error).message}; last board ${last}; wanted ${JSON.stringify(expected)}`);
  }
}

/** The late settled must reach the consumer after the rollback was stored, otherwise the test checks a race instead of the rule. */
async function waitTombstone(pool: pg.Pool | undefined, id: string, rabbitUrl: string): Promise<void> {
  if (pool) {
    await waitUntil('tombstone row', 20_000, async () => {
      const { rowCount } = await pool.query(`SELECT 1 FROM bets WHERE bet_id = $1 AND status = 'rolled_back'`, [id]);
      return rowCount ? true : undefined;
    }, 50);
    return;
  }
  await waitUntil('empty queue', 20_000, async () => ((await queueDepth(rabbitUrl)) === 0 ? true : undefined), 100);
  await sleep(1500);
}

function table(rows: string[][]): string {
  const widths = rows[0]!.map((_, col) => Math.max(...rows.map((r) => r[col]!.length)));
  return rows.map((r) => '  ' + r.map((cell, col) => cell.padEnd(widths[col]!)).join('  ')).join('\n');
}
