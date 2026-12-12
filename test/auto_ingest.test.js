import test from 'node:test';
import assert from 'node:assert/strict';
import { autoIngestDraw, parseRows } from '../src/lib/auto_ingest.js';
import { createTestDb } from './harness.js';

const csv = (rows) => '開催回,日付\r\n' + rows.join('\r\n') + '\r\n';
const fakeFetch = (text, ok = true) => async () => ({ ok, status: ok ? 200 : 500, arrayBuffer: async () => new TextEncoder().encode(text).buffer });
const seed = async (db) => db.prepare(`INSERT INTO lottery_draws(draw_id,draw_number,draw_date,n1,n2,n3,n4,n5,n6,bonus_number,source) VALUES('loto6-2162',2162,'2026-12-10',3,7,10,21,23,43,32,'t')`).run();
const jst = (s) => Date.parse(s + '+09:00');
const row2163 = '2163,2026/12/14,1,2,3,4,5,6,7,0,0,0,0,0,0,0,0,0,0,0';

test('自動取り込み: 次の回だけ追加し、同じ回は二重登録しない', async () => {
  const db = createTestDb(); await seed(db);
  const f = fakeFetch(csv(['2162,2026/12/10,3,7,10,21,23,43,32,0,0,0,0,0,0,0,0,0,0,0', row2163]));
  const r = await autoIngestDraw(db, jst('2026-12-14T19:40:00'), f);
  assert.equal(r.status, 'inserted');
  const d = await db.prepare('SELECT * FROM lottery_draws WHERE draw_number=2163').first();
  assert.equal(d.draw_date, '2026-12-14'); assert.equal(d.bonus_number, 7); assert.equal(d.source, 'mizuho_csv');
  const again = await autoIngestDraw(db, jst('2026-12-14T19:50:00'), f);
  assert.equal(again.status, 'skipped');
  assert.equal((await db.prepare('SELECT COUNT(*) c FROM lottery_draws').first()).c, 2);
});

test('自動取り込み: 抽せん前・未公開・不正データ・通信失敗では、何も登録しない', async () => {
  const db = createTestDb(); await seed(db);
  const cnt = async () => (await db.prepare('SELECT COUNT(*) c FROM lottery_draws').first()).c;
  assert.equal((await autoIngestDraw(db, jst('2026-12-14T12:00:00'), fakeFetch(csv([row2163])))).status, 'skipped');
  assert.equal((await autoIngestDraw(db, jst('2026-12-14T19:40:00'), fakeFetch(csv(['2162,2026/12/10,3,7,10,21,23,43,32,0'])))).status, 'not_yet');
  assert.equal((await autoIngestDraw(db, jst('2026-12-14T19:40:00'), fakeFetch(csv(['2163,2026/12/14,1,1,3,4,5,6,7,0'])))).status, 'not_yet');
  assert.equal((await autoIngestDraw(db, jst('2026-12-14T19:40:00'), fakeFetch(csv(['2163,2026/12/20,1,2,3,4,5,6,7,0'])))).status, 'error');
  assert.equal((await autoIngestDraw(db, jst('2026-12-14T19:40:00'), fakeFetch('', false))).status, 'error');
  assert.equal(await cnt(), 1);
});

test('自動取り込み: CSVの行を正しく読む', () => {
  const r = parseRows(csv(['2161,2026/12/7,41,3,9,13,21,40,18,0']));
  assert.deepEqual(r[0], { draw_number: 2161, draw_date: '2026-12-07', numbers: [3, 9, 13, 21, 40, 41], bonus: 18 });
});
