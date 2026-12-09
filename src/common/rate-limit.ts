import type { DynamicModule } from '@nestjs/common';
import { SkipThrottle, ThrottlerModule } from '@nestjs/throttler';
import type { AppConfig } from '../config/config.js';

const WINDOWS = { second: 1_000, minute: 60_000 } as const;

/** Per client IP, in memory of one API process: a short window against bursts and a minute window against steady floods. */
export function rateLimitModule(config: AppConfig): DynamicModule {
  return ThrottlerModule.forRoot({
    errorMessage: 'Слишком много запросов, подождите немного',
    // The default key includes the controller and handler, which would give every route its own budget.
    generateKey: (_context, tracker, window) => `${window}:${tracker}`,
    throttlers: [
      { name: 'second', ttl: WINDOWS.second, limit: config.RATE_LIMIT_PER_SECOND },
      { name: 'minute', ttl: WINDOWS.minute, limit: config.RATE_LIMIT_PER_MINUTE },
    ],
  });
}

/** Bare @SkipThrottle() skips only a throttler named "default", so every named window is listed. */
export const SkipRateLimit = () => SkipThrottle({ second: true, minute: true });
