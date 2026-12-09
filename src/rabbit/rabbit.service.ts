import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import amqp, { type AmqpConnectionManager, type ChannelWrapper } from 'amqp-connection-manager';
import type { Channel, ConsumeMessage } from 'amqplib';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { assertTopology, BETS_EXCHANGE } from './topology.js';

const PUBLISH_TIMEOUT_MS = 10_000;
const RESUBSCRIBE_DELAY_MS = 1_000;

/** The broker confirmed the message but no queue was bound to take it. */
export class UnroutableError extends Error {}

@Injectable()
export class RabbitService implements OnApplicationShutdown {
  private readonly logger = new Logger(RabbitService.name);
  private readonly connection: AmqpConnectionManager;
  private readonly publisher: ChannelWrapper;
  private readonly consumers = new Set<ChannelWrapper>();
  /** messageIds the broker returned as unroutable; basic.return always arrives before the confirm. */
  private readonly returned = new Set<string>();
  private closing = false;

  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    this.connection = amqp.connect([config.RABBITMQ_URL]);
    this.connection.on('connect', () => this.logger.log('RabbitMQ connected'));
    this.connection.on('disconnect', ({ err }) => this.logger.warn(`RabbitMQ disconnected: ${err?.message}`));
    this.publisher = this.connection.createChannel({
      name: 'publisher',
      confirm: true,
      publishTimeout: PUBLISH_TIMEOUT_MS,
      setup: async (channel: Channel) => {
        this.logChannelErrors(channel, 'publisher');
        channel.on('return', (msg: ConsumeMessage) => {
          if (msg.properties.messageId) this.returned.add(String(msg.properties.messageId));
        });
        await assertTopology(channel);
      },
    });
  }

  isConnected(): boolean {
    return this.connection.isConnected();
  }

  ready(): Promise<void> {
    return this.publisher.waitForConnect();
  }

  /** Resolves only after the broker confirms the message and routes it to at least one queue. */
  publish(routingKey: string, body: unknown, headers?: Record<string, unknown>, exchange = BETS_EXCHANGE): Promise<void> {
    return this.send(exchange, routingKey, Buffer.from(JSON.stringify(body)), headers);
  }

  /** Exact queue delivery through the default exchange; the queue is asserted by the topology. */
  publishToQueue(queue: string, content: Buffer, headers: Record<string, unknown>): Promise<void> {
    return this.send('', queue, content, headers);
  }

  /**
   * Consumes on a raw channel so the handler acks on the same channel that delivered the message.
   * The wrapper re-runs the setup after a reconnect. If the broker cancels the consumer or closes only the channel,
   * the connection stays up and nothing would resubscribe, so a fresh wrapper is created.
   */
  async consumeRaw(
    queue: string,
    prefetch: number,
    onMessage: (channel: Channel, msg: ConsumeMessage) => Promise<void>,
  ): Promise<{ stop: () => Promise<void> }> {
    let stopped = false;
    let current: ChannelWrapper | undefined;
    let active: { channel: Channel; consumerTag: string } | undefined;

    const resubscribe = (wrapper: ChannelWrapper, reason: string) => {
      if (stopped || this.closing || wrapper !== current) return;
      this.logger.warn(`Consumer on ${queue} lost (${reason}), resubscribing`);
      current = undefined;
      this.consumers.delete(wrapper);
      void wrapper.close().catch(() => undefined);
      setTimeout(() => {
        if (!stopped && !this.closing) subscribe();
      }, RESUBSCRIBE_DELAY_MS);
    };

    const subscribe = (): ChannelWrapper => {
      const wrapper: ChannelWrapper = this.connection.createChannel({
        name: `consumer:${queue}`,
        confirm: false,
        setup: async (channel: Channel) => {
          this.logChannelErrors(channel, `consumer:${queue}`);
          await assertTopology(channel);
          await channel.prefetch(prefetch);
          const { consumerTag } = await channel.consume(queue, (msg) => {
            if (msg) void onMessage(channel, msg);
            else resubscribe(wrapper, 'cancelled by the broker');
          });
          active = { channel, consumerTag };
          channel.once('close', () => {
            if (this.connection.isConnected()) resubscribe(wrapper, 'channel closed');
          });
        },
      });
      current = wrapper;
      this.consumers.add(wrapper);
      return wrapper;
    };

    await subscribe().waitForConnect();
    return {
      stop: async () => {
        stopped = true;
        await active?.channel.cancel(active.consumerTag).catch(() => undefined);
      },
    };
  }

  async onApplicationShutdown(): Promise<void> {
    this.closing = true;
    await Promise.all([...this.consumers].map((c) => c.close().catch(() => undefined)));
    await this.publisher.close().catch(() => undefined);
    await this.connection.close().catch(() => undefined);
  }

  /** amqplib throws an 'error' event that has no listener, and the wrapper listens only for 'close' on the raw channel. */
  private logChannelErrors(channel: Channel, name: string): void {
    channel.on('error', (error: Error) => this.logger.warn(`RabbitMQ channel ${name} error: ${error.message}`));
  }

  private async send(exchange: string, routingKey: string, content: Buffer, headers?: Record<string, unknown>): Promise<void> {
    const messageId = randomUUID();
    try {
      await this.publisher.publish(exchange, routingKey, content, {
        persistent: true,
        mandatory: true,
        contentType: 'application/json',
        messageId,
        headers,
      });
    } catch (error) {
      this.returned.delete(messageId);
      throw error;
    }
    if (this.returned.delete(messageId)) {
      throw new UnroutableError(`No queue is bound for ${exchange || 'the default exchange'} / ${routingKey}`);
    }
  }
}
