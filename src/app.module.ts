import { resolve } from 'node:path';
import { type DynamicModule, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ServeStaticModule } from '@nestjs/serve-static';
import { ThrottlerGuard } from '@nestjs/throttler';
import { rateLimitModule } from './common/rate-limit.js';
import { APP_CONFIG, demoEnabled, type AppConfig } from './config/config.js';
import { DbModule } from './db/db.module.js';
import { DemoModule } from './demo/demo.module.js';
import { GameModule } from './game/game.module.js';
import { HealthController } from './health/health.controller.js';
import { RabbitModule } from './rabbit/rabbit.module.js';
import { ScoringModule } from './scoring/scoring.module.js';
import { TournamentsModule } from './tournaments/tournaments.module.js';

@Module({})
export class AppModule {
  static forRoot(config: AppConfig): DynamicModule {
    const roles = new Set(config.ROLES);
    const configModule: DynamicModule = {
      module: class ConfigModule {},
      global: true,
      providers: [{ provide: APP_CONFIG, useValue: config }],
      exports: [APP_CONFIG],
    };
    return {
      module: AppModule,
      imports: [
        configModule,
        DbModule,
        RabbitModule,
        ...(roles.has('api') ? [TournamentsModule, rateLimitModule(config)] : []),
        ...(roles.has('api') && demoEnabled(config) ? [DemoModule] : []),
        ...(roles.has('api') ? [ServeStaticModule.forRoot({ rootPath: resolve(process.cwd(), 'public'), serveRoot: '/app' })] : []),
        ...(roles.has('consumer') ? [ScoringModule] : []),
        ...(roles.has('game') ? [GameModule] : []),
      ],
      controllers: roles.has('api') ? [HealthController] : [],
      providers: roles.has('api') ? [{ provide: APP_GUARD, useClass: ThrottlerGuard }] : [],
    };
  }
}

