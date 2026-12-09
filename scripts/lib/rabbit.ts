import amqp, { type ChannelModel, type ConfirmChannel, type GetMessage } from 'amqplib';
import { assertTopology, BETS_EXCHANGE, SCORING_DLQ, SCORING_QUEUE } from '../../src/rabbit/topology.js';
import { sleep } from './stats.js';

export interface OutMessage {
  routingKey: string;
  body: Buffer;
}

export interface Publisher {
  /** Messages the broker returned as unroutable (no queue is bound to their routing key). */
  unroutable: number;
  /** Publishes the batch and resolves when the broker has confirmed every message. */
  publishBatch(messages: OutMessage[], onSent?: (index: number, at: number) => void): Promise<void>;
  /** Straight to the scoring queue through the default exchange; the consumer then sees the queue name as routing key. */
  sendToQueue(body: Buffer): Promise<void>;
  close(): Promise<void>;
}

export async function openPublisher(url: string): Promise<Publisher> {
  const connection: ChannelModel = await amqp.connect(url);
  const channel: ConfirmChannel = await connection.createConfirmChannel();
  await assertTopology(channel);
  const publisher: Publisher = {
    unroutable: 0,
    async publishBatch(messages, onSent) {
      for (const [index, message] of messages.entries()) {
        onSent?.(index, Date.now());
        const ok = channel.publish(BETS_EXCHANGE, message.routingKey, message.body, {
          persistent: true,
          contentType: 'application/json',
          mandatory: true,
        });
        if (!ok) await new Promise<void>((resolve) => channel.once('drain', resolve));
      }
      await channel.waitForConfirms();
    },
    async sendToQueue(body) {
      channel.sendToQueue(SCORING_QUEUE, body, { persistent: true, contentType: 'application/json' });
      await channel.waitForConfirms();
    },
    async close() {
      await channel.close().catch(() => undefined);
      await connection.close().catch(() => undefined);
    },
  };
  channel.on('return', () => {
    publisher.unroutable += 1;
  });
  return publisher;
}

export interface DeadLetter {
  reason: string;
  routingKey: string;
  body: string;
}

/**
 * Takes dead letters whose body contains `marker` out of the DLQ for good and puts everyone else's back.
 * Polls until `expected` messages are collected or the timeout passes.
 */
export async function collectDeadLetters(url: string, marker: string, expected: number, timeoutMs: number): Promise<DeadLetter[]> {
  const connection = await amqp.connect(url);
  const channel = await connection.createChannel();
  const mine: DeadLetter[] = [];
  const foreign: GetMessage[] = [];
  try {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      for (let msg = await channel.get(SCORING_DLQ, { noAck: false }); msg; msg = await channel.get(SCORING_DLQ, { noAck: false })) {
        const body = msg.content.toString('utf8');
        if (body.includes(marker)) {
          const headers = msg.properties.headers ?? {};
          mine.push({ reason: String(headers['x-reject-reason'] ?? ''), routingKey: String(headers['x-original-routing-key'] ?? ''), body });
          channel.ack(msg);
        } else {
          foreign.push(msg);
        }
      }
      if (mine.length >= expected || Date.now() > deadline) break;
      await sleep(300);
    }
  } finally {
    for (const msg of foreign) channel.nack(msg, false, true);
    await channel.close().catch(() => undefined);
    await connection.close().catch(() => undefined);
  }
  return mine;
}

/** Ready messages in the scoring queue (unacked ones are not counted). */
export async function queueDepth(url: string): Promise<number> {
  const connection = await amqp.connect(url);
  try {
    const channel = await connection.createChannel();
    const { messageCount } = await channel.checkQueue(SCORING_QUEUE);
    return messageCount;
  } finally {
    await connection.close().catch(() => undefined);
  }
}
