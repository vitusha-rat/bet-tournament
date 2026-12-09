import { loadConfig } from '../../src/config/config.js';

const base = { DATABASE_URL: 'postgres://x', RABBITMQ_URL: 'amqp://x', ADMIN_API_KEY: 'test-admin-key-0123456789' };

describe('config', () => {
  it('does not start the game role without the demo', () => {
    expect(() => loadConfig({ ...base, ROLES: 'api,consumer,game' })).toThrow(/ROLES=game requires the demo/);
    expect(() => loadConfig({ ...base, ROLES: 'game', DEMO_DEV_AUTH: 'true', NODE_ENV: 'production' })).toThrow(/ROLES=game requires the demo/);
    expect(loadConfig({ ...base, ROLES: 'api,game', DEMO_DEV_AUTH: 'true', NODE_ENV: 'development' }).ROLES).toEqual(['api', 'game']);
  });

  it('defaults to api and consumer and rejects unknown NODE_ENV', () => {
    expect(loadConfig(base).ROLES).toEqual(['api', 'consumer']);
    expect(() => loadConfig({ ...base, NODE_ENV: 'staging' })).toThrow(/NODE_ENV/);
  });
});
