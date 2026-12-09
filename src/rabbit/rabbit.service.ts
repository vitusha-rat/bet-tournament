import { Inject, Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import amqp, { type AmqpConnectionManager, type ChannelWrapper } from 'amqp-connection-manager';
import type { Channel, ConsumeMessage } from 'amqplib';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { assertTopology, BETS_EXCHANGE } from './topology.js';

@Injectable()
export class RabbitService implements OnApplicationShutdown {
  private readonly logger = new Logger(RabbitService.name);
  private readonly connection: AmqpConnectionManager;
  private readonly publisher: ChannelWrapper;
  private consumer?: ChannelWrapper;

  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    this.connection = amqp.connect([config.RABBITMQ_URL]);
    this.connection.on('connect', () => this.logger.log('RabbitMQ connected'));
    this.connection.on('disconnect', ({ err }) => this.logger.warn(`RabbitMQ disconnected: ${err?.message}`));
    this.publisher = this.connection.createChannel({
      name: 'publisher',
      confirm: true,
      setup: (channel: Channel) => assertTopology(channel),
    });
  }

  isConnected(): boolean {
    return this.connection.isConnected();
  }

  ready(): Promise<void> {
    return this.publisher.waitForConnect();
  }

  /** Resolves only after the broker confirms the message. */
  async publish(routingKey: string, body: unknown, headers?: Record<string, unknown>, exchange = BETS_EXCHANGE): Promise<void> {
    await this.publisher.publish(exchange, routingKey, Buffer.from(JSON.stringify(body)), {
      persistent: true,
      contentType: 'application/json',
      headers,
    });
  }

  /** Exact queue delivery through the default exchange; the queue is asserted by the topology. */
  async publishToQueue(queue: string, content: Buffer, headers: Record<string, unknown>): Promise<void> {
    await this.publisher.publish('', queue, content, { persistent: true, contentType: 'application/json', headers });
  }

  /**
   * Consumes on a raw channel so the handler acks on the same channel that delivered the message.
   * The setup runs again on every reconnect.
   */
  async consumeRaw(
    queue: string,
    prefetch: number,
    onMessage: (channel: Channel, msg: ConsumeMessage) => Promise<void>,
  ): Promise<{ stop: () => Promise<void> }> {
    let active: { channel: Channel; consumerTag: string } | undefined;
    this.consumer = this.connection.createChannel({
      name: `consumer:${queue}`,
      confirm: false,
      setup: async (channel: Channel) => {
        await assertTopology(channel);
        await channel.prefetch(prefetch);
        const { consumerTag } = await channel.consume(queue, (msg) => {
          if (msg) void onMessage(channel, msg);
        });
        active = { channel, consumerTag };
      },
    });
    await this.consumer.waitForConnect();
    return {
      stop: async () => {
        await active?.channel.cancel(active.consumerTag).catch(() => undefined);
      },
    };
  }

  async onApplicationShutdown(): Promise<void> {
    await this.consumer?.close().catch(() => undefined);
    await this.publisher.close().catch(() => undefined);
    await this.connection.close().catch(() => undefined);
  }
}
