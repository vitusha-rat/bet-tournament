import { CanActivate, ExecutionContext, Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';
import { APP_CONFIG, type AppConfig } from '../config/config.js';

const digest = (s: string) => createHash('sha256').update(s).digest();

@Injectable()
export class AdminGuard implements CanActivate {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  canActivate(context: ExecutionContext): boolean {
    const key = context.switchToHttp().getRequest<Request>().header('x-admin-key') ?? '';
    if (!timingSafeEqual(digest(key), digest(this.config.ADMIN_API_KEY))) throw new UnauthorizedException('Invalid X-Admin-Key');
    return true;
  }
}
