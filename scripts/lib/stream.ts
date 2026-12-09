import { formatCents, expectedPoints } from './oracle.js';
import { createRng, randInt } from './rng.js';
import type { OutMessage } from './rabbit.js';

export interface StreamOptions {
  count: number;
  players: number;
  dupRate: number;
  rollbackRate: number;
  currencies: string[];
  rates: Map<string, string>;
  seed: number;
  prefix: string;
  fromMs: number;
  toMs: number;
}

export interface StreamResult {
  messages: Generator<OutMessage & { betId: string; isFirstSettled: boolean }>;
  /** Valid only after the generator is exhausted. */
  expected(): Expected;
}

export interface Expected {
  events: number;
  betIds: number;
  rolledBack: number;
  /** Points per player the service must end up with; players with 0 are absent. */
  points: Map<string, number>;
  totalPoints: number;
}

interface Tracked {
  playerId: string;
  points: number;
  rolledBack: boolean;
}

const ROLLBACK_FIRST_SHARE = 0.3;

/**
 * Deterministic stream (same options, same events). The final state does not depend on delivery order:
 * a rollback that overtakes its settled event leaves a tombstone and the late settled is rejected,
 * which is the same end state as settle-then-rollback. Conflicting duplicates are left to the scenario,
 * because there the outcome depends on which event wins.
 */
export function generateStream(opts: StreamOptions): StreamResult {
  const rng = createRng(opts.seed);
  const bets = new Map<string, Tracked>();
  let events = 0;

  function* messages(): Generator<OutMessage & { betId: string; isFirstSettled: boolean }> {
    for (let i = 0; events < opts.count; i++) {
      const betId = `${opts.prefix}b${i}`;
      const playerId = `${opts.prefix}p${randInt(rng, opts.players)}`;
      const currency = opts.currencies[randInt(rng, opts.currencies.length)]!;
      const stakeCents = 100 + randInt(rng, 49_901);
      const outcome = rng();
      const winCents = outcome < 0.5 ? 0 : outcome < 0.55 ? stakeCents : Math.round(stakeCents * (1.01 + rng() * 4));
      const stake = formatCents(stakeCents);
      const winAmount = formatCents(winCents);
      const settledAt = new Date(opts.fromMs + Math.floor(rng() * (opts.toMs - opts.fromMs))).toISOString();
      const settled = Buffer.from(JSON.stringify({ betId, playerId, currency, stake, winAmount, settledAt }));
      const rollback = Buffer.from(JSON.stringify({ betId }));
      const rate = opts.rates.get(currency);
      if (!rate) throw new Error(`no rate for ${currency}`);

      const wantsRollback = rng() < opts.rollbackRate;
      const rollbackFirst = wantsRollback && rng() < ROLLBACK_FIRST_SHARE;
      const wantsDup = rng() < opts.dupRate;
      const tracked: Tracked = { playerId, points: expectedPoints(stake, winAmount, rate), rolledBack: false };

      const plan: { key: string; body: Buffer; first: boolean }[] = [];
      if (rollbackFirst) plan.push({ key: 'bet.rollback', body: rollback, first: false });
      plan.push({ key: 'bet.settled', body: settled, first: true });
      if (wantsDup) plan.push({ key: 'bet.settled', body: settled, first: false });
      if (wantsRollback && !rollbackFirst) plan.push({ key: 'bet.rollback', body: rollback, first: false });

      for (const step of plan) {
        if (events >= opts.count) return;
        events += 1;
        if (step.key === 'bet.rollback') {
          const known = bets.get(betId) ?? tracked;
          known.rolledBack = true;
          bets.set(betId, known);
        } else if (!bets.has(betId)) {
          bets.set(betId, tracked);
        }
        yield { routingKey: step.key, body: step.body, betId, isFirstSettled: step.first };
      }
    }
  }

  return {
    messages: messages(),
    expected() {
      const points = new Map<string, number>();
      let rolledBack = 0;
      for (const bet of bets.values()) {
        if (bet.rolledBack) rolledBack += 1;
        else if (bet.points > 0) points.set(bet.playerId, (points.get(bet.playerId) ?? 0) + bet.points);
      }
      return { events, betIds: bets.size, rolledBack, points, totalPoints: [...points.values()].reduce((a, b) => a + b, 0) };
    },
  };
}
