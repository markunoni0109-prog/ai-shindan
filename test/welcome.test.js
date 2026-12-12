import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { createTestDb, createTestEnv } from './harness.js';

const origin = { origin: 'https://ai-hunter.jp' };
const post = (env, path, body) => worker.fetch(new Request(`https://api.test${path}`, {
  method: 'POST', headers: { ...origin, 'content-type': 'application/json' }, body: JSON.stringify(body),
}), env);
const anon = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

test('初回無料: 一人一回、5予測が発行され、金額0で区別できる', async () => {
  const db = createTestDb(); const env = createTestEnv(db);
  const r = await post(env, '/api/welcome/generate', { anon_id: anon(1) });
  assert.equal(r.status, 200);
  const b = await r.json();
  assert.equal(b.allowed_predictions, 5); assert.equal(b.outcome, 'created'); assert.ok(b.claim_token);
  const pay = await db.prepare(`SELECT plan_code, amount, payment_status FROM payments`).first();
  assert.deepEqual({ ...pay }, { plan_code: 'pack5', amount: 0, payment_status: 'paid' });
  // 受け取り（既存のclaim）で、5つ生成・保存される
  const c = await post(env, '/api/predictions/claim', { claim_token: b.claim_token });
  assert.equal(c.status, 200);
  const cb = await c.json(); assert.equal(cb.predictions.length, 5);
  // 2回目は断る
  const again = await post(env, '/api/welcome/generate', { anon_id: anon(1) });
  assert.equal(again.status, 409); assert.equal((await again.json()).error.code, 'welcome_already_used');
  assert.equal((await db.prepare('SELECT COUNT(*) c FROM welcome_grants').first()).c, 1);
});

test('初回無料: 受け取り前の通信断は復旧でき、二重に発行されない', async () => {
  const db = createTestDb(); const env = createTestEnv(db);
  const a = await (await post(env, '/api/welcome/generate', { anon_id: anon(2) })).json();
  const b = await (await post(env, '/api/welcome/generate', { anon_id: anon(2) })).json();
  assert.equal(b.outcome, 'recovered'); assert.notEqual(a.claim_token, b.claim_token);
  assert.equal((await db.prepare('SELECT COUNT(*) c FROM payments').first()).c, 1);
  assert.equal((await post(env, '/api/predictions/claim', { claim_token: b.claim_token })).status, 200);
});

test('初回無料: 同時に届いても、付与は1回だけ', async () => {
  const db = createTestDb(); const env = createTestEnv(db);
  const rs = await Promise.all([1, 2, 3].map(() => post(env, '/api/welcome/generate', { anon_id: anon(3) })));
  const ok = rs.filter((r) => r.status === 200).length;
  assert.ok(ok >= 1);
  assert.equal((await db.prepare('SELECT COUNT(*) c FROM welcome_grants').first()).c, 1);
  assert.equal((await db.prepare(`SELECT COUNT(*) c FROM payments WHERE amount = 0`).first()).c, 1);
});

test('初回無料: anon_idが不正なら拒否。販売プランは10予測300円', async () => {
  const env = createTestEnv(createTestDb());
  assert.equal((await post(env, '/api/welcome/generate', { anon_id: 'x' })).status, 400);
  const { PLAN_CATALOG, isPurchasablePlan } = await import('../src/lib/plans.js');
  assert.equal(isPurchasablePlan('pack10'), true); assert.equal(isPurchasablePlan('pack5'), false);
  assert.equal(PLAN_CATALOG.pack10.amount, 300); assert.equal(PLAN_CATALOG.pack10.allowed_predictions, 10);
});

test('24時間1口の無料枠のAPIは、既定（本番相当）では閉じている', async () => {
  const env = createTestEnv(createTestDb(), { FREE_DAILY_ENABLED: undefined });
  const r = await post(env, '/api/free/generate', { anon_id: anon(9) });
  assert.equal(r.status, 410); assert.equal((await r.json()).error.code, 'free_daily_closed');
  const ok = await post(createTestEnv(createTestDb()), '/api/free/generate', { anon_id: anon(9) });
  assert.equal(ok.status, 200);
});
