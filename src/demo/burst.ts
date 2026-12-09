import { randomUUID } from 'node:crypto';
import Big from 'big.js';
import { BOT_NAMES } from '../game/bots.js';
import { RoutingKey } from '../rabbit/topology.js';

export interface BurstMessage {
  routingKey: (typeof RoutingKey)[keyof typeof RoutingKey];
  body: Record<string, string>;
}

export interface BurstPlan {
  messages: BurstMessage[];
  settled: number;
  duplicates: number;
  rollbacks: number;
}

const BASE_EVENTS = 40;

/**
 * A mixed stream for one player and a few rivals: settled bets in USD/EUR/GBP, ~15% exact duplicates,
 * ~10% rollbacks of earlier burst bets and ~5% rollback-before-settled pairs.
 */
export function planBurst(playerId: string, currencies: string[], now = Date.now(), rand = Math.random): BurstPlan {
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;
  const rivals = Array.from({ length: 3 }, () => `burst:${pick(BOT_NAMES)}`);
  const players = [playerId, playerId, ...rivals];
  const plan: BurstPlan = { messages: [], settled: 0, duplicates: 0, rollbacks: 0 };
  const sent: BurstMessage[] = [];

  const settledEvent = (): BurstMessage => {
    const stake = new Big(5 + Math.floor(rand() * 9_500) / 100);
    const won = rand() < 0.55;
    const winAmount = won ? stake.times(1.2 + rand() * 1.8).round(2, Big.roundDown) : new Big(0);
    return {
      routingKey: RoutingKey.Settled,
      body: {
        betId: `burst-${randomUUID()}`,
        playerId: pick(players),
        currency: pick(currencies),
        stake: stake.toFixed(2),
        winAmount: winAmount.toFixed(2),
        settledAt: new Date(now - Math.floor(rand() * 60_000)).toISOString(),
      },
    };
  };

  for (let i = 0; i < BASE_EVENTS; i++) {
    const roll = rand();
    if (roll < 0.15 && sent.length > 0) {
      plan.messages.push(pick(sent));
      plan.duplicates++;
    } else if (roll < 0.25 && sent.length > 0) {
      plan.messages.push({ routingKey: RoutingKey.Rollback, body: { betId: pick(sent).body.betId! } });
      plan.rollbacks++;
    } else if (roll < 0.3) {
      const event = settledEvent();
      plan.messages.push({ routingKey: RoutingKey.Rollback, body: { betId: event.body.betId! } }, event);
      plan.rollbacks++;
      plan.settled++;
    } else {
      const event = settledEvent();
      plan.messages.push(event);
      sent.push(event);
      plan.settled++;
    }
  }
  return plan;
}
