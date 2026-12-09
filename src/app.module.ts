import { type DynamicModule, Module } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from './config/config.js';
import { DbModule } from './db/db.module.js';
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
        ...(roles.has('api') ? [TournamentsModule] : []),
        ...(roles.has('consumer') ? [ScoringModule] : []),
      ],
      controllers: roles.has('api') ? [HealthController] : [],
    };
  }
}
