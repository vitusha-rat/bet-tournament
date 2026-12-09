import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  NotFoundException,
  Post,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import Big from 'big.js';
import { z } from 'zod';
import { BetLimitError, MAX_BETS_PER_ROUND, PriceUnavailableError, RoundClosedError } from '../game/rounds.service.js';
import { InsufficientFundsError, TopUpNotNeededError } from '../game/wallet.js';
import { DemoAuthGuard, Player, type DemoPlayer } from './demo-auth.guard.js';
import { DemoService, type BurstResult, type DemoState, type MyBet } from './demo.service.js';

const BURST_INTERVAL_MS = 10_000;

const betSchema = z.object({
  roundId: z.number().int().positive().optional(),
  side: z.enum(['up', 'down'], { error: 'Выберите сторону: вверх или вниз' }),
  amount: z
    .union([z.string().trim(), z.number().finite()])
    .transform(String)
    .refine((v) => /^\d{1,4}(\.\d{1,2})?$/.test(v) && new Big(v).gte(1) && new Big(v).lte(1000), {
      error: 'Сумма ставки от 1 до 1000, не больше двух знаков после запятой',
    })
    .transform((v) => new Big(v).toFixed(2)),
});

@Controller('demo')
@UseGuards(DemoAuthGuard)
export class DemoController {
  private readonly lastBurst = new Map<string, number>();

  constructor(private readonly demo: DemoService) {}

  @Get('state')
  state(@Player() player: DemoPlayer): Promise<DemoState> {
    return this.demo.state(player);
  }

  @Post('bets')
  async placeBet(@Player() player: DemoPlayer, @Body() body: unknown): Promise<MyBet> {
    const parsed = betSchema.safeParse(body ?? {});
    if (!parsed.success) throw new BadRequestException({ message: parsed.error.issues[0]?.message ?? 'Неверная ставка' });
    try {
      return await this.demo.placeBet(player, parsed.data.side, parsed.data.amount, parsed.data.roundId);
    } catch (error) {
      if (error instanceof RoundClosedError) throw new ConflictException({ message: 'Приём ставок на этот раунд закрыт' });
      if (error instanceof PriceUnavailableError) {
        throw new ServiceUnavailableException({ message: 'Цена BTC сейчас недоступна, приём ставок на паузе' });
      }
      if (error instanceof InsufficientFundsError) {
        throw new ConflictException({ message: `Не хватает денег: на балансе $${error.balance}` });
      }
      if (error instanceof BetLimitError) {
        throw new HttpException({ message: `Не больше ${MAX_BETS_PER_ROUND} ставок за раунд` }, HttpStatus.TOO_MANY_REQUESTS);
      }
      throw error;
    }
  }

  @Post('rollback-last')
  @HttpCode(200)
  async rollbackLast(@Player() player: DemoPlayer): Promise<{ betId: string; hadPoints: boolean }> {
    const rolledBack = await this.demo.rollbackLast(player);
    if (!rolledBack) throw new NotFoundException({ message: 'Пока нечего откатывать: нет рассчитанных ставок' });
    return rolledBack;
  }

  @Post('topup')
  @HttpCode(200)
  async topUp(@Player() player: DemoPlayer): Promise<{ balance: string }> {
    try {
      return { balance: await this.demo.topUp(player) };
    } catch (error) {
      if (error instanceof TopUpNotNeededError) throw new ConflictException({ message: 'Пополнить можно, когда на балансе меньше $1' });
      throw error;
    }
  }

  @Post('burst')
  @HttpCode(200)
  burst(@Player() player: DemoPlayer): Promise<BurstResult> {
    const now = Date.now();
    if (now - (this.lastBurst.get(player.playerId) ?? 0) < BURST_INTERVAL_MS) {
      throw new HttpException({ message: 'Залп можно раз в 10 секунд' }, HttpStatus.TOO_MANY_REQUESTS);
    }
    this.lastBurst.set(player.playerId, now);
    for (const [id, at] of this.lastBurst) if (now - at >= BURST_INTERVAL_MS) this.lastBurst.delete(id);
    return this.demo.burst(player);
  }
}
