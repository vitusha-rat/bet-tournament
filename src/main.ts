import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module.js';
import { loadConfig } from './config/config.js';
import { runMigrations } from './db/migrate.js';

async function bootstrap(): Promise<void> {
  const config = loadConfig();
  await runMigrations(config.DATABASE_URL);
  const app = await NestFactory.create<NestExpressApplication>(AppModule.forRoot(config), { bufferLogs: false });
  app.disable('x-powered-by');
  if (config.TRUST_PROXY_HOPS > 0) app.set('trust proxy', config.TRUST_PROXY_HOPS);
  app.enableShutdownHooks();
  if (config.ROLES.includes('api')) {
    await app.listen(config.PORT);
    Logger.log(`HTTP on :${config.PORT}, roles ${config.ROLES.join(',')}`, 'Bootstrap');
  } else {
    await app.init();
    Logger.log(`Roles ${config.ROLES.join(',')}`, 'Bootstrap');
  }
}

void bootstrap();
