import { BeforeApplicationShutdown, Inject, Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import type { Channel, ConsumeMessage } from 'amqplib';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { RabbitService } from '../rabbit/rabbit.service.js';
import { RoutingKey, SCORING_DLQ, SCORING_QUEUE } from '../rabbit/topology.js';
import { betRollbackSchema, betSettledSchema, parseEventJson } from './events.js';
import { InvariantError, RetryLaterError, ScoringService, type Outcome } from './scoring.service.js';

const CONTENTION_PG_CODES = new Set(['40001', '40P01', '55P03']);
const UNAVAILABLE_PG_CODES = new Set(['57P01', '57P02', '57P03', '53300']);
const MAX_INLINE_ATTEMPTS = 4;
const UNAVAILABLE_PAUSE_MS = 5_000;
const DRAIN_TIMEOUT_MS = 15_000;

/**
 * requeue: the event itself cannot be processed yet; reject counts a delivery attempt and the broker delays it.
 * pause: the database is unreachable; nack after a pause, which in RabbitMQ 4.3 does not spend delivery attempts,
 * so an outage never pushes valid events into the DLQ.
 */
type Handled = { ack: true; reason?: string } | { requeue: true; error: string } | { pause: true; error: string };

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
    // Deliveries still running after the timeout stay unacked; the broker redelivers them after the channel closes.
    await Promise.race([Promise.allSettled([...this.inFlight]), sleep(DRAIN_TIMEOUT_MS, { unref: true })]);
  }

  /** Acks and rejects go to the channel that delivered the message: delivery tags are channel-scoped. */
  private async onMessage(channel: Channel, msg: ConsumeMessage): Promise<void> {
    const result = await this.handle(msg);
    try {
      if ('pause' in result) {
        this.logger.warn(`Database unavailable, returning ${msg.fields.routingKey} in ${UNAVAILABLE_PAUSE_MS} ms: ${result.error}`);
        await sleep(UNAVAILABLE_PAUSE_MS);
        channel.nack(msg, false, true);
        return;
      }
      if ('requeue' in result) {
        this.logger.warn(`Requeue ${msg.fields.routingKey}: ${result.error}`);
        channel.reject(msg, true);
        return;
      }
      if (result.reason) {
        await this.rabbit.publishToQueue(SCORING_DLQ, msg.content, {
          ...msg.properties.headers,
          'x-reject-reason': result.reason,
          'x-original-routing-key': msg.fields.routingKey,
          'x-original-message-id': msg.properties.messageId,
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
        const code = errorCode(error);
        if (isUnavailable(error, code)) return { pause: true, error: (error as Error).message };
        // Class 22 is a data exception (bad encoding, out-of-range value): the same payload fails the same way on every retry.
        // Not 22003: one bet cannot overflow, only a player's total can, and a rollback may make room again.
        if (code?.startsWith('22') && code !== '22003') return { ack: true, reason: `data_exception_${code}` };
        if (code && CONTENTION_PG_CODES.has(code) && attempt < MAX_INLINE_ATTEMPTS) {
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

/** Drizzle wraps driver errors, so the details may sit on the cause. */
function errorCode(error: unknown): string | undefined {
  const e = error as { code?: unknown; cause?: { code?: unknown } };
  const code = e.code ?? e.cause?.code;
  return typeof code === 'string' ? code : undefined;
}

/** pg reports a dropped or unreachable server without a code, only by message. */
const POOL_UNAVAILABLE = /Connection terminated|timeout exceeded when trying to connect|connection error and is not queryable/;

/** Unreachable server (a Node network error such as ECONNREFUSED or ENOTFOUND), restarting server or full pool. */
function isUnavailable(error: unknown, code: string | undefined): boolean {
  const e = error as { message?: unknown; syscall?: unknown; cause?: { message?: unknown; syscall?: unknown } };
  if (e.syscall !== undefined || e.cause?.syscall !== undefined) return true;
  if (code !== undefined && (code.startsWith('08') || UNAVAILABLE_PG_CODES.has(code))) return true;
  return POOL_UNAVAILABLE.test(`${String(e.message)} ${String(e.cause?.message)}`);
}

const sleep = (ms: number, { unref = false } = {}) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (unref) timer.unref();
  });
