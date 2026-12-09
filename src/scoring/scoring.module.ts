import { Module } from '@nestjs/common';
import { BetsConsumer } from './bets.consumer.js';
import { ScoringService } from './scoring.service.js';

@Module({ providers: [ScoringService, BetsConsumer], exports: [ScoringService] })
export class ScoringModule {}
