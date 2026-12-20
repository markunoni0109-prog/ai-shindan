import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { inspectDrawFile } from '../src/lib/auto_ingest.js';
import { createTestDb } from './harness.js';

const FILE_2163 = fs.readFileSync(new URL('./fixtures/A1022163.CSV', import.meta.url));
const seed = async (db) => db.prepare(`INSERT INTO lottery_draws(draw_id,draw_number,draw_date,n1,n2,n3,n4,n5,n6,bonus_number,source) VALUES('loto6-2162',2162,'2026-12-10',3,7,10,21,23,43,32,'t')`).run();
const at = Date.parse('2026-12-14T19:40:00+09:00');
const res = (body, status = 200, ct = 'text/csv') => async () => ({ ok: status < 300, status, headers: { get: () => ct }, arrayBuffer: async () => Uint8Array.from(body).buffer });

test('診断: 読めるファイルなら readable、登録はしない', async () => {
  const db = createTestDb(); await seed(db);
  const r = await inspectDrawFile(db, at, res(FILE_2163));
  assert.equal(r.step, 'readable'); assert.equal(r.expected, 2163); assert.equal(r.parsed.bonus, 38); assert.equal(r.gate_open, true);
  assert.equal((await db.prepare('SELECT COUNT(*) c FROM lottery_draws').first()).c, 1);
});
test('診断: 404・403・接続失敗・読めない、を区別する', async () => {
  const db = createTestDb(); await seed(db);
  assert.equal((await inspectDrawFile(db, at, res([], 404))).step, 'not_published');
  const r403 = await inspectDrawFile(db, at, res(Buffer.from('Access Denied'), 403, 'text/html'));
  assert.equal(r403.step, 'http_error'); assert.equal(r403.http_status, 403); assert.match(r403.head, /Access Denied/);
  const rf = await inspectDrawFile(db, at, async () => { throw new TypeError('Network connection lost'); });
  assert.equal(rf.step, 'fetch_failed'); assert.match(rf.fetch_error, /TypeError: Network connection lost/);
  assert.equal((await inspectDrawFile(db, at, res(Buffer.from('<html></html>'), 200, 'text/html'))).step, 'unparseable');
});
