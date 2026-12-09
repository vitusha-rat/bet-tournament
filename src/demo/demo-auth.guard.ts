import { CanActivate, createParamDecorator, ExecutionContext, Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';
import { APP_CONFIG, demoDevAuth, type AppConfig } from '../config/config.js';
import { verifyInitData } from './init-data.js';

export interface DemoPlayer {
  playerId: string;
  name: string;
}

const INIT_DATA_MAX_AGE_SECONDS = 86_400;
const DEV_PLAYER_ID = /^[a-z0-9:_-]{1,40}$/i;

type PlayerRequest = Request & { player?: DemoPlayer };

/** `Authorization: tma <initData>` from Telegram, or `dev <playerId>` when local dev auth is on. */
@Injectable()
export class DemoAuthGuard implements CanActivate {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<PlayerRequest>();
    const player = this.authenticate(req.header('authorization') ?? '');
    if (!player) throw new UnauthorizedException({ message: 'Не удалось войти. Откройте приложение из Telegram' });
    req.player = player;
    return true;
  }

  private authenticate(header: string): DemoPlayer | null {
    const space = header.indexOf(' ');
    const scheme = header.slice(0, space).toLowerCase();
    const value = header.slice(space + 1).trim();
    if (space < 0 || !value) return null;

    if (scheme === 'tma' && this.config.TELEGRAM_BOT_TOKEN) {
      const user = verifyInitData(value, this.config.TELEGRAM_BOT_TOKEN, INIT_DATA_MAX_AGE_SECONDS);
      return user ? { playerId: `tg:${user.id}`, name: user.first_name ?? user.username ?? `Игрок ${user.id}` } : null;
    }
    if (scheme === 'dev' && demoDevAuth(this.config) && DEV_PLAYER_ID.test(value)) return { playerId: value, name: value };
    return null;
  }
}

export const Player = createParamDecorator((_data: unknown, context: ExecutionContext): DemoPlayer => {
  return context.switchToHttp().getRequest<PlayerRequest>().player!;
});
