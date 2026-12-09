import type { Side } from './payout.js';

export const BOT_NAMES = ['alice', 'boris', 'vera', 'gleb', 'dina', 'egor', 'zoya', 'ilya', 'kira', 'lev'] as const;

export interface BotBet {
  betId: string;
  playerId: string;
  side: Side;
  stake: string;
}

/** mulberry32: the same round always gets the same bots, so a restart re-inserts identical rows. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** Bots for a round: count in [min, max], distinct names, 1–50 USD, at least one on each side when there are two or more. */
export function botBets(roundId: number, min: number, max: number): BotBet[] {
  const rand = seededRandom(roundId);
  const lo = Math.min(min, BOT_NAMES.length);
  const hi = Math.min(Math.max(min, max), BOT_NAMES.length);
  const count = lo + Math.floor(rand() * (hi - lo + 1));
  const names: string[] = [...BOT_NAMES];
  for (let i = names.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [names[i], names[j]] = [names[j]!, names[i]!];
  }
  return names.slice(0, count).map((name, k) => ({
    betId: `g${roundId}-bot${k}`,
    playerId: `bot:${name}`,
    side: k === 0 ? 'up' : k === 1 ? 'down' : rand() < 0.5 ? 'up' : 'down',
    stake: `${1 + Math.floor(rand() * 50)}.00`,
  }));
}
