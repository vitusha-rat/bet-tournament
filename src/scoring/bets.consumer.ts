import { BeforeApplicationShutdown, Inject, Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import type { Channel, ConsumeMessage } from 'amqplib';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { RabbitService } from '../rabbit/rabbit.service.js';
import { RoutingKey, SCORING_DLQ, SCORING_QUEUE } from '../rabbit/topology.js';
import { betRollbackSchema, betSettledSchema, parseEventJson } from './events.js';
import { InvariantError, RetryLaterError, ScoringService, type Outcome } from './scoring.service.js';

const RETRYABLE_PG_CODES = new Set(['40001', '40P01', '55P03', '57P01', '57P03', '53300']);
const MAX_INLINE_ATTEMPTS = 4;

type Handled = { ack: true; reason?: string } | { requeue: true; error: string };

@Injectable()
export class BetsConsumer implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly logger = new Logger(BetsConsumer.name);
  private readonly inFlight = new Set<Promise<void>>();
  private stopConsuming?: () => Promise<void>;

  constructor(
    private readonly rabbit: RabbitService,
    private readonly scoring: ScoringService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    const { stop } = await this.rabbit.consumeRaw(SCORING_QUEUE, this.config.CONSUMER_PREFETCH, (channel, msg) => {
      const work = this.onMessage(channel, msg).finally(() => this.inFlight.delete(work));
      this.inFlight.add(work);
      return work;
    });
    this.stopConsuming = stop;
    this.logger.log(`Consuming ${SCORING_QUEUE} with prefetch ${this.config.CONSUMER_PREFETCH}`);
  }

  /** Stops taking new deliveries and lets in-flight ones commit and ack before connections close. */
  async beforeApplicationShutdown(): Promise<void> {
    await this.stopConsuming?.();
    await Promise.allSettled([...this.inFlight]);
  }

  /** Acks and rejects go to the channel that delivered the message: delivery tags are channel-scoped. */
  private async onMessage(channel: Channel, msg: ConsumeMessage): Promise<void> {
    const result = await this.handle(msg);
    try {
      if ('requeue' in result) {
        this.logger.warn(`Requeue ${msg.fields.routingKey}: ${result.error}`);
        channel.reject(msg, true);
        return;
      }
      if (result.reason) {
        await this.rabbit.publishToQueue(SCORING_DLQ, msg.content, {
          'x-reject-reason': result.reason,
          'x-original-routing-key': msg.fields.routingKey,
        });
        this.logger.warn(`Dead-lettered ${msg.fields.routingKey}: ${result.reason}`);
      }
      channel.ack(msg);
    } catch (error) {
      // Channel gone or DLQ publish failed: the broker redelivers the unacked message, idempotency absorbs it.
      this.logger.error(`Could not settle delivery: ${(error as Error).message}`);
      try {
        channel.reject(msg, true);
      } catch {
        /* channel already closed */
      }
    }
  }

  private async handle(msg: ConsumeMessage): Promise<Handled> {
    let payload: unknown;
    try {
      payload = parseEventJson(msg.content.toString('utf8'));
    } catch {
      return { ack: true, reason: 'invalid_json' };
    }

    const run = this.route(msg.fields.routingKey, payload);
    if (typeof run === 'string') return { ack: true, reason: run };

    for (let attempt = 1; ; attempt++) {
      try {
        const outcome = await run();
        this.logger.debug(`${msg.fields.routingKey} -> ${outcome.kind}`);
        return outcome.kind === 'rejected' ? { ack: true, reason: outcome.reason } : { ack: true };
      } catch (error) {
        if (error instanceof RetryLaterError) return { requeue: true, error: error.message };
        const retryable = isRetryable(error);
        if (retryable && attempt < MAX_INLINE_ATTEMPTS) {
          await sleep(100 * 2 ** attempt);
          continue;
        }
        if (error instanceof InvariantError) this.logger.error(error.message);
        return { requeue: true, error: (error as Error).message };
      }
    }
  }

  private route(routingKey: string, payload: unknown): (() => Promise<Outcome>) | string {
    if (routingKey === RoutingKey.Settled) {
      const parsed = betSettledSchema.safeParse(payload);
      return parsed.success ? () => this.scoring.settle(parsed.data) : 'invalid_payload';
    }
    if (routingKey === RoutingKey.Rollback) {
      const parsed = betRollbackSchema.safeParse(payload);
      return parsed.success ? () => this.scoring.rollback(parsed.data) : 'invalid_payload';
    }
    return 'unknown_event_type';
  }
}

function isRetryable(error: unknown): boolean {
  const code = (error as { code?: string; cause?: { code?: string } }).code ?? (error as { cause?: { code?: string } }).cause?.code;
  return code !== undefined && (RETRYABLE_PG_CODES.has(code) || code.startsWith('08') || code === 'ECONNREFUSED' || code === 'ECONNRESET');
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
