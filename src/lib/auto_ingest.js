// 当せん番号の自動取り込み（みずほ銀行の公式ファイルから、次の回だけを追加）。
// - みずほは、回ごとに1ファイル（例: 第2163回 = A1022163.CSV、文字コードは Shift_JIS）を公開している。
// - 追加のみ（INSERT OR IGNORE）。既存の抽せん結果は、変更・削除しない。
// - 「いま登録済みの最後の回 + 1」だけ受け付ける。回号・数字・日付が不正なら何もしない。
// - 失敗しても例外を投げない（研究・購入の処理を止めない）。
// - 採点は、既存の自動処理（研究のcron・catchUpPredictions）が行う。ここでは行わない。
export const MIZUHO_LOTO6_FILE_BASE = 'https://www.mizuhobank.co.jp/retail/takarakuji/loto/loto6/csv/';
export const drawFileUrl = (n) => `${MIZUHO_LOTO6_FILE_BASE}A102${n}.CSV`;
const DAY = 86400000;

/** バイト列を、1バイト=1文字の文字列にする（TextDecoderの'latin1'は0x80〜0x9Fが別の文字になるので使わない） */
export function bytesToBinary(buf) {
  let s = '';
  for (let i = 0; i < buf.length; i++) s += String.fromCharCode(buf[i]);
  return s;
}

/** JSTの「年-月-日」文字列と、その日0時(UTC換算)のms */
export function jstParts(ms) {
  const d = new Date(ms + 9 * 3600000);
  const y = d.getUTCFullYear(), m = d.getUTCMonth() + 1, day = d.getUTCDate();
  const ymd = `${y}-${String(m).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return { ymd, hour: d.getUTCHours(), minute: d.getUTCMinutes(), dayStartMs: Date.UTC(y, m - 1, day) };
}
const ymdToMs = (s) => { const [y, m, d] = s.split('-').map(Number); return Date.UTC(y, m - 1, d); };

/**
 * 1回分のファイル（Shift_JISを latin1 として読んだ文字列）から、結果を取り出す。
 * 形式（日本語部分は2バイト文字なので、数字と区切りだけを手がかりにする）:
 *   第2163回ロト６,…,令和8年12月14日,…
 *   本数字,05,15,21,27,36,40,ボーナス数字,38
 * 読めない・不正なときは null。
 */
export function parseDrawFile(text) {
  const lines = String(text).split(/\r?\n/);
  let draw_number = null, draw_date = null;
  for (const line of lines) {
    const h = /^\x91\xe6(\d{1,5})\x89\xf1/.exec(line);
    if (!h) continue;
    draw_number = Number(h[1]);
    const d = /,\x97\xdf\x98a(\d{1,2})\x94N(\d{1,2})\x8c\x8e(\d{1,2})\x93\xfa/.exec(line);
    if (d) draw_date = `${2018 + Number(d[1])}-${d[2].padStart(2, '0')}-${d[3].padStart(2, '0')}`;
    break;
  }
  if (!draw_number || !draw_date) return null;
  const line = lines.find((l) => l.startsWith('\x96{\x90\x94\x8e\x9a,'));
  if (!line) return null;
  const c = line.trim().split(',');
  if (c.length < 9) return null;
  const nums = c.slice(1, 7).map((x) => (/^\d{1,2}$/.test(x) ? Number(x) : NaN)).sort((a, b) => a - b);
  const bonus = /^\d{1,2}$/.test(c[8]) ? Number(c[8]) : NaN;
  const ok = nums.every((n) => Number.isInteger(n) && n >= 1 && n <= 43) && new Set(nums).size === 6
    && Number.isInteger(bonus) && bonus >= 1 && bonus <= 43 && !nums.includes(bonus);
  return ok ? { draw_number, draw_date, numbers: nums, bonus } : null;
}

/**
 * 次の回の結果が公開されていれば、1件だけ登録する。
 * 戻り値: { status: 'inserted'|'skipped'|'not_yet'|'error', ... }
 */
export async function autoIngestDraw(db, nowMs, fetchFn = fetch) {
  try {
    const last = await db.prepare('SELECT draw_number AS n, draw_date AS d FROM lottery_draws ORDER BY draw_number DESC LIMIT 1').first();
    if (!last) return { status: 'skipped', reason: 'no_base_draw' };
    const now = jstParts(nowMs);
    // 前回から3日以上たち、かつ19:30(JST)を過ぎてから取りにいく（抽せんは月・木の18:45）
    const gapDays = Math.floor((now.dayStartMs - ymdToMs(last.d)) / DAY);
    const after1930 = now.hour > 19 || (now.hour === 19 && now.minute >= 30);
    if (gapDays < 3 || (gapDays < 5 && !after1930)) return { status: 'skipped', reason: 'too_early' };

    const expected = last.n + 1;
    const res = await fetchFn(`${drawFileUrl(expected)}?t=${nowMs}`, { headers: { 'user-agent': 'ai-hunter-research/1.0' } });
    if (res.status === 404) return { status: 'not_yet', expected };
    if (!res.ok) return { status: 'error', reason: `http_${res.status}` };
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.length > 20000) return { status: 'error', reason: 'too_large' };
    const row = parseDrawFile(bytesToBinary(buf));
    if (!row) return { status: 'error', reason: 'unparseable' };
    if (row.draw_number !== expected) return { status: 'error', reason: 'draw_number_mismatch' };

    // 日付の妥当性：前回より後、かつ今日(JST)より未来でない
    const rowMs = ymdToMs(row.draw_date);
    if (!(rowMs > ymdToMs(last.d)) || rowMs > now.dayStartMs || (rowMs - ymdToMs(last.d)) / DAY > 14) return { status: 'error', reason: 'bad_date' };

    const drawId = `loto6-${row.draw_number}`;
    await db.prepare(`INSERT OR IGNORE INTO lottery_draws(draw_id,draw_number,draw_date,n1,n2,n3,n4,n5,n6,bonus_number,source) VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
      .bind(drawId, row.draw_number, row.draw_date, ...row.numbers, row.bonus, 'mizuho_csv').run();
    return { status: 'inserted', draw_id: drawId };
  } catch (e) {
    return { status: 'error', reason: String(e && e.message || e).slice(0, 120) };
  }
}

/**
 * 診断用（登録はしない）。「いま、Workerからみずほのファイルがどう見えるか」を返す。
 * 取り込みが失敗した原因（通信できない／ブロックされる／まだ無い／読めない）を、画面で確認するためのもの。
 */
export async function inspectDrawFile(db, nowMs, fetchFn = fetch, drawNumber = null) {
  const out = {};
  try {
    const last = await db.prepare('SELECT draw_number AS n, draw_date AS d FROM lottery_draws ORDER BY draw_number DESC LIMIT 1').first();
    out.last_draw = last ? last.n : null;
    out.expected = drawNumber || (last ? last.n + 1 : null);
    if (!out.expected) return { ...out, step: 'no_base_draw' };
    const now = jstParts(nowMs);
    out.now_jst = `${now.ymd} ${String(now.hour).padStart(2, '0')}:${String(now.minute).padStart(2, '0')}`;
    if (last) {
      const gapDays = Math.floor((now.dayStartMs - ymdToMs(last.d)) / DAY);
      const after1930 = now.hour > 19 || (now.hour === 19 && now.minute >= 30);
      out.gate_open = !(gapDays < 3 || (gapDays < 5 && !after1930));
      out.gap_days = gapDays;
    }
    out.url = drawFileUrl(out.expected);
    let res;
    try {
      res = await fetchFn(`${out.url}?t=${nowMs}`, { headers: { 'user-agent': 'ai-hunter-research/1.0' } });
    } catch (e) {
      return { ...out, step: 'fetch_failed', fetch_error: String(e && e.name || 'Error') + ': ' + String(e && e.message || e).slice(0, 120) };
    }
    out.http_status = res.status;
    out.content_type = (res.headers && res.headers.get && res.headers.get('content-type')) || null;
    if (res.status === 404) return { ...out, step: 'not_published' };
    const buf = new Uint8Array(await res.arrayBuffer());
    out.bytes = buf.length;
    out.head = bytesToBinary(buf.slice(0, 60)).replace(/[^\x20-\x7e]/g, '?');
    if (!res.ok) return { ...out, step: 'http_error' };
    const row = parseDrawFile(bytesToBinary(buf));
    if (!row) return { ...out, step: 'unparseable' };
    out.parsed = { draw_number: row.draw_number, draw_date: row.draw_date, numbers: row.numbers, bonus: row.bonus };
    return { ...out, step: row.draw_number === out.expected ? 'readable' : 'draw_number_mismatch' };
  } catch (e) {
    return { ...out, step: 'error', error: String(e && e.message || e).slice(0, 120) };
  }
}
