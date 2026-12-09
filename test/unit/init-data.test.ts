import { createHmac } from 'node:crypto';
import { verifyInitData } from '../../src/demo/init-data.js';

const TOKEN = '123456:TEST-token';

function sign(fields: Record<string, string>, token = TOKEN): string {
  const dcs = Object.entries(fields).map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(token).digest();
  const hash = createHmac('sha256', secret).update(dcs).digest('hex');
  return new URLSearchParams({ ...fields, hash }).toString();
}

describe('verifyInitData', () => {
  const now = 1_765_000_000_000;
  const fields = { auth_date: String(now / 1000 - 60), query_id: 'AAE', user: JSON.stringify({ id: 42, first_name: 'Ann' }) };

  it('accepts data signed with the bot token', () => {
    expect(verifyInitData(sign(fields), TOKEN, 86_400, now)?.id).toBe(42);
  });

  it('rejects data signed with another token', () => {
    expect(verifyInitData(sign(fields, '999:other'), TOKEN, 86_400, now)).toBeNull();
  });

  it('rejects tampered user', () => {
    const tampered = sign(fields).replace('%22id%22%3A42', '%22id%22%3A43');
    expect(verifyInitData(tampered, TOKEN, 86_400, now)).toBeNull();
  });

  it('rejects stale auth_date', () => {
    const old = { ...fields, auth_date: String(now / 1000 - 90_000) };
    expect(verifyInitData(sign(old), TOKEN, 86_400, now)).toBeNull();
  });
});
