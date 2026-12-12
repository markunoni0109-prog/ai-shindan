// 当せん番号の自動取り込み（みずほ銀行の公式CSVから、次の回だけを追加）。
// - 追加のみ（INSERT OR IGNORE）。既存の抽せん結果は、変更・削除しない。
// - 「いま登録済みの最後の回 + 1」だけ受け付ける。数字・日付が不正なら何もしない。
// - 失敗しても例外を投げない（研究・購入の処理を止めない）。
// - 採点は、既存の自動処理（研究のcron・catchUpPredictions）が行う。ここでは行わない。
export const MIZUHO_LOTO6_CSV = 'https://www.mizuhobank.co.jp/retail/takarakuji/loto/loto6/csv/A10006.CSV';
const TAIL_BYTES = 6000; // 末尾だけ読む（CPU節約）
const DAY = 86400000;

/** JSTの「年-月-日」文字列と、その日0時(UTC換算)のms */
export function jstParts(ms) {
  const d = new Date(ms + 9 * 3600000);
  const y = d.getUTCFullYear(), m = d.getUTCMonth() + 1, day = d.getUTCDate();
  const ymd = `${y}-${String(m).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return { ymd, hour: d.getUTCHours(), minute: d.getUTCMinutes(), dayStartMs: Date.UTC(y, m - 1, day) };
}
const ymdToMs = (s) => { const [y, m, d] = s.split('-').map(Number); return Date.UTC(y, m - 1, d); };

/** CSV末尾のテキストから、行を新しい順にパースする。不正な行は捨てる。 */
export function parseRows(text) {
  const out = [];
  for (const line of String(text).split(/\r?\n/)) {
    const c = line.trim().split(',');
    if (c.length < 9 || !/^\d+$/.test(c[0])) continue;
    const m = /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/.exec(c[1]);
    if (!m) continue;
    const nums = c.slice(2, 8).map(Number).sort((a, b) => a - b);
    const bonus = Number(c[8]);
    const ok = nums.every((n) => Number.isInteger(n) && n >= 1 && n <= 43) && new Set(nums).size === 6
      && Number.isInteger(bonus) && bonus >= 1 && bonus <= 43 && !nums.includes(bonus);
    if (!ok) continue;
    out.push({ draw_number: Number(c[0]), draw_date: `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`, numbers: nums, bonus });
  }
  return out;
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

    const res = await fetchFn(MIZUHO_LOTO6_CSV, { headers: { 'user-agent': 'ai-hunter-research/1.0' } });
    if (!res.ok) return { status: 'error', reason: `http_${res.status}` };
    const buf = new Uint8Array(await res.arrayBuffer());
    const tail = new TextDecoder('latin1').decode(buf.slice(Math.max(0, buf.length - TAIL_BYTES)));
    const row = parseRows(tail).find((r) => r.draw_number === last.n + 1);
    if (!row) return { status: 'not_yet', expected: last.n + 1 };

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
