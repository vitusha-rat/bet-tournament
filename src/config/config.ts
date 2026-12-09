import { z } from 'zod';

const ROLES = ['api', 'consumer', 'game'] as const;
export type Role = (typeof ROLES)[number];

const ratesSchema = z
  .string()
  .transform((raw, ctx) => {
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      ctx.addIssue({ code: 'custom', message: 'RATES_TO_USD must be JSON' });
      return z.NEVER;
    }
  })
  .pipe(z.record(z.string().regex(/^[A-Z]{3,5}$/), z.union([z.number().positive(), z.string().regex(/^\d+(\.\d+)?$/)])))
  .refine((rates) => Object.values(rates).every((r) => Number(r) > 0 && Number(r) <= 1000), 'rates must be in (0, 1000]')
  .transform((rates) => new Map(Object.entries(rates).map(([code, rate]) => [code, String(rate)])));

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.string().min(1),
  RABBITMQ_URL: z.string().min(1),
  ROLES: z
    .string()
    .default('api,consumer')
    .transform((s) => s.split(',').map((r) => r.trim()).filter(Boolean))
    .pipe(z.array(z.enum(ROLES)).min(1)),
  RATES_TO_USD: ratesSchema,
  ADMIN_API_KEY: z.string().min(16),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  TELEGRAM_BOT_TOKEN: z.string().optional(),
  DEMO_DEV_AUTH: z.stringbool().default(false),
  CONSUMER_PREFETCH: z.coerce.number().int().positive().default(50),
  DB_POOL_SIZE: z.coerce.number().int().positive().default(10),
  GAME_ROUND_SECONDS: z.coerce.number().int().min(5).default(30),
  GAME_FEE: z.coerce.number().min(0).max(0.5).default(0.05),
  GAME_BOTS_MIN: z.coerce.number().int().min(0).default(3),
  GAME_BOTS_MAX: z.coerce.number().int().min(0).default(6),
});

export type AppConfig = z.infer<typeof envSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.safeParse({ ...env, RATES_TO_USD: env.RATES_TO_USD ?? '{"USD":1}' });
  if (!parsed.success) {
    throw new Error(`Invalid configuration:\n${z.prettifyError(parsed.error)}`);
  }
  if (parsed.data.ROLES.includes('game') && !demoEnabled(parsed.data)) {
    throw new Error(
      'Invalid configuration:\nROLES=game requires the demo: set TELEGRAM_BOT_TOKEN, or DEMO_DEV_AUTH=true with NODE_ENV=development',
    );
  }
  return parsed.data;
}

/** Demo endpoints exist only with a bot token or local dev auth (only with NODE_ENV=development). */
export const demoDevAuth = (config: AppConfig): boolean => config.DEMO_DEV_AUTH && config.NODE_ENV === 'development';
export const demoEnabled = (config: AppConfig): boolean => Boolean(config.TELEGRAM_BOT_TOKEN) || demoDevAuth(config);

export const APP_CONFIG = Symbol('APP_CONFIG');
