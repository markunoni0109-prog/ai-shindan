import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { autoIngestDraw, parseDrawFile, drawFileUrl, bytesToBinary } from '../src/lib/auto_ingest.js';
import { createTestDb } from './harness.js';

// みずほが公開している、第2163回の実ファイル（Shift_JIS）
const FILE_2163 = fs.readFileSync(new URL('./fixtures/A1022163.CSV', import.meta.url));
const latin = (b) => bytesToBinary(b);
const bytes = (s) => Uint8Array.from(Buffer.from(s, 'latin1'));
const replaceIn = (buf, from, to) => bytes(latin(buf).replace(from, to));

const respond = (body, status = 200) => async (url) => {
  respond.lastUrl = url;
  return { ok: status >= 200 && status < 300, status, arrayBuffer: async () => Uint8Array.from(typeof body === 'string' ? Buffer.from(body) : body).buffer };
};
const seed = async (db) => db.prepare(`INSERT INTO lottery_draws(draw_id,draw_number,draw_date,n1,n2,n3,n4,n5,n6,bonus_number,source) VALUES('loto6-2162',2162,'2026-12-10',3,7,10,21,23,43,32,'t')`).run();
const jst = (s) => Date.parse(s + '+09:00');
const cnt = async (db) => (await db.prepare('SELECT COUNT(*) c FROM lottery_draws').first()).c;

test('自動取り込み: 実ファイル（第2163回）を正しく読む', () => {
  const r = parseDrawFile(latin(FILE_2163));
  assert.deepEqual(r, { draw_number: 2163, draw_date: '2026-12-14', numbers: [5, 15, 21, 27, 36, 40], bonus: 38 });
});

test('自動取り込み: ファイルの場所は、回号から決まる', () => {
  assert.equal(drawFileUrl(2163), 'https://www.mizuhobank.co.jp/retail/takarakuji/loto/loto6/csv/A1022163.CSV');
});

test('自動取り込み: 次の回だけ追加し、同じ回は二重登録しない', async () => {
  const db = createTestDb(); await seed(db);
  const f = respond(FILE_2163);
  const r = await autoIngestDraw(db, jst('2026-12-14T19:40:00'), f);
  assert.equal(r.status, 'inserted');
  assert.match(respond.lastUrl, /\/A1022163\.CSV\?t=\d+$/);
  const d = await db.prepare('SELECT * FROM lottery_draws WHERE draw_number=2163').first();
  assert.equal(d.draw_date, '2026-12-14'); assert.equal(d.bonus_number, 38); assert.equal(d.source, 'mizuho_csv');
  assert.deepEqual([d.n1, d.n2, d.n3, d.n4, d.n5, d.n6], [5, 15, 21, 27, 36, 40]);
  const again = await autoIngestDraw(db, jst('2026-12-14T19:50:00'), f);
  assert.equal(again.status, 'skipped');
  assert.equal(await cnt(db), 2);
});

test('自動取り込み: 抽せん前・未公開・通信失敗では、何も登録しない', async () => {
  const db = createTestDb(); await seed(db);
  assert.equal((await autoIngestDraw(db, jst('2026-12-14T12:00:00'), respond(FILE_2163))).status, 'skipped');
  assert.equal((await autoIngestDraw(db, jst('2026-12-14T19:40:00'), respond('not found', 404))).status, 'not_yet');
  const e500 = await autoIngestDraw(db, jst('2026-12-14T19:40:00'), respond('', 500));
  assert.equal(e500.status, 'error'); assert.equal(e500.reason, 'http_500');
  assert.equal(await cnt(db), 1);
});

test('自動取り込み: 不正なファイルでは、何も登録しない', async () => {
  const db = createTestDb(); await seed(db);
  const at = jst('2026-12-14T19:40:00');
  // HTMLのエラーページが200で返ってきた
  assert.equal((await autoIngestDraw(db, at, respond('<html>error</html>'))).reason, 'unparseable');
  // 違う回のファイルが返ってきた（2162回を探しているのに2161回）
  const db2 = createTestDb(); await db2.prepare(`INSERT INTO lottery_draws(draw_id,draw_number,draw_date,n1,n2,n3,n4,n5,n6,bonus_number,source) VALUES('loto6-2161',2161,'2026-12-07',3,9,13,21,40,41,18,'t')`).run();
  assert.equal((await autoIngestDraw(db2, jst('2026-12-10T19:40:00'), respond(FILE_2163))).reason, 'draw_number_mismatch');
  // 日付が未来
  assert.equal((await autoIngestDraw(db, at, respond(replaceIn(FILE_2163, '12\x8c\x8e14\x93\xfa,', '12\x8c\x8e20\x93\xfa,')))).reason, 'bad_date');
  // 本数字が重複
  assert.equal((await autoIngestDraw(db, at, respond(replaceIn(FILE_2163, ',05,15,21,', ',05,05,21,')))).reason, 'unparseable');
  // ボーナスが本数字と同じ
  assert.equal((await autoIngestDraw(db, at, respond(replaceIn(FILE_2163, ',38\r\n', ',40\r\n')))).reason, 'unparseable');
  assert.equal(await cnt(db), 1);
});
