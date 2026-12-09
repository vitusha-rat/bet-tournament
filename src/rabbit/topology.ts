import type { Channel } from 'amqplib';

export const BETS_EXCHANGE = 'bets';
export const DEAD_LETTER_EXCHANGE = 'bets.dlx';
export const SCORING_QUEUE = 'tournament.bets';
export const SCORING_DLQ = 'tournament.bets.dlq';
export const DELIVERY_LIMIT = 10;

export const RoutingKey = {
  Settled: 'bet.settled',
  Rollback: 'bet.rollback',
} as const;

export async function assertTopology(channel: Channel): Promise<void> {
  await channel.assertExchange(BETS_EXCHANGE, 'topic', { durable: true });
  await channel.assertExchange(DEAD_LETTER_EXCHANGE, 'fanout', { durable: true });
  await channel.assertQueue(SCORING_DLQ, { durable: true, arguments: { 'x-queue-type': 'quorum' } });
  await channel.bindQueue(SCORING_DLQ, DEAD_LETTER_EXCHANGE, '');
  await channel.assertQueue(SCORING_QUEUE, {
    durable: true,
    arguments: {
      'x-queue-type': 'quorum',
      // basic.reject counts as a failed delivery (RabbitMQ 4.3); after the limit the broker dead-letters the message.
      'x-delivery-limit': DELIVERY_LIMIT,
      'x-delayed-retry-type': 'failed',
      'x-delayed-retry-min': 2_000,
      'x-delayed-retry-max': 30_000,
      'x-dead-letter-exchange': DEAD_LETTER_EXCHANGE,
      'x-dead-letter-strategy': 'at-least-once',
      'x-overflow': 'reject-publish',
      'x-max-length': 5_000_000,
    },
  });
  for (const key of Object.values(RoutingKey)) await channel.bindQueue(SCORING_QUEUE, BETS_EXCHANGE, key);
}
