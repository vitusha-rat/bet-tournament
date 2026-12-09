import { Controller, Get, Inject, ServiceUnavailableException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { SkipRateLimit } from '../common/rate-limit.js';
import { DB, type Db } from '../db/db.module.js';
import { RabbitService } from '../rabbit/rabbit.service.js';

/** Not rate-limited: Docker polls it, and it only runs SELECT 1. */
@SkipRateLimit()
@Controller('health')
export class HealthController {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly rabbit: RabbitService,
  ) {}

  @Get()
  async check(): Promise<{ status: 'ok' }> {
    const db = await this.db.execute(sql`SELECT 1`).then(() => true, () => false);
    if (!db || !this.rabbit.isConnected()) throw new ServiceUnavailableException({ db, rabbit: this.rabbit.isConnected() });
    return { status: 'ok' };
  }
}
