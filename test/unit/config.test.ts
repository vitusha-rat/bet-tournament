import { loadConfig } from '../../src/config/config.js';

const base = { DATABASE_URL: 'postgres://x', RABBITMQ_URL: 'amqp://x', ADMIN_API_KEY: 'test-admin-key-0123456789' };

describe('config', () => {
  it('does not start the game role without the demo', () => {
    expect(() => loadConfig({ ...base, ROLES: 'api,consumer,game' })).toThrow(/ROLES=game requires the demo/);
    expect(() => loadConfig({ ...base, ROLES: 'game', DEMO_DEV_AUTH: 'true', NODE_ENV: 'production' })).toThrow(/ROLES=game requires the demo/);
    expect(loadConfig({ ...base, ROLES: 'api,game', DEMO_DEV_AUTH: 'true', NODE_ENV: 'development' }).ROLES).toEqual(['api', 'game']);
    expect(() => loadConfig({ ...base, ROLES: 'game', DEMO_DEV_AUTH: 'true', NODE_ENV: 'development', RATES_TO_USD: '{"EUR":1.08}' })).toThrow(
      /must include USD/,
    );
  });

  it('keeps rates exact and within the stored scale', () => {
    expect(loadConfig({ ...base, RATES_TO_USD: '{"EUR":1.0800000001}' }).RATES_TO_USD.get('EUR')).toBe('1.0800000001');
    expect(() => loadConfig({ ...base, RATES_TO_USD: '{"EUR":0.99999999999}' })).toThrow(/at most 10 fractional digits/);
    expect(() => loadConfig({ ...base, RATES_TO_USD: '{"EUR":0}' })).toThrow(/rates must be in/);
  });

  it('defaults to api and consumer and rejects unknown NODE_ENV', () => {
    expect(loadConfig(base).ROLES).toEqual(['api', 'consumer']);
    expect(() => loadConfig({ ...base, NODE_ENV: 'staging' })).toThrow(/NODE_ENV/);
  });
});
