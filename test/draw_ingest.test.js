import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { createTestDb, createTestEnv } from './harness.js';

const origin = { origin: 'https://ai-hunter.jp' };
const call = (env, body, key = 'sec') =>
  worker.fetch(new Request('https://api.test/api/admin/draws', {
    method: 'POST',
    headers: { ...origin, 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  }), env);
const draw = (n, nums = [3, 9, 13, 21, 40, 41], bonus = 18) => ({ draw_number: n, draw_date: '2026-12-07', numbers: nums, bonus_number: bonus });

test('登録口: 合言葉が違うと拒否し、CORSでauthorizationを許可する', async () => {
  const env = createTestEnv(createTestDb(), { DRAW_INGEST_SECRET: 'sec' });
  assert.equal((await call(env, draw(1), 'bad')).status, 401);
  const pre = await worker.fetch(new Request('https://api.test/api/admin/draws', { method: 'OPTIONS', headers: { ...origin, 'access-control-request-method': 'POST' } }), env);
  assert.match(pre.headers.get('access-control-allow-headers'), /authorization/);
});

test('登録口: 確認(dry_run)は登録せず、本登録は次の回だけ受け付ける', async () => {
  const db = createTestDb();
  const env = createTestEnv(db, { DRAW_INGEST_SECRET: 'sec' });
  let r = await call(env, draw(2160, [1, 2, 3, 4, 5, 6], 7)); assert.equal(r.status, 200);
  const count = async () => (await db.prepare('SELECT COUNT(*) AS c FROM lottery_draws').first()).c;
  assert.equal(await count(), 1);
  r = await call(env, { ...draw(2161), dry_run: true }); assert.equal(r.status, 200); assert.equal((await r.json()).dry_run, true);
  assert.equal(await count(), 1);
  r = await call(env, draw(2163)); assert.equal(r.status, 409); assert.equal((await r.json()).error.expected, 2161);
  r = await call(env, draw(2161)); assert.equal(r.status, 200);
  assert.equal(await count(), 2);
  r = await call(env, draw(2161)); assert.equal((await r.json()).already_exists, true);
  assert.equal(await count(), 2);
});

test('登録口: 不正な数字は登録しない', async () => {
  const db = createTestDb();
  const env = createTestEnv(db, { DRAW_INGEST_SECRET: 'sec' });
  for (const bad of [draw(1, [1, 1, 2, 3, 4, 5]), draw(1, [1, 2, 3, 4, 5, 44]), draw(1, [1, 2, 3, 4, 5, 6], 6), { ...draw(1), draw_date: '12/7' }]) {
    assert.equal((await call(env, bad)).status, 400);
  }
});
