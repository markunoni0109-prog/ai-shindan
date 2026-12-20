import { generateClaimToken, hashClaimToken, generateAccessToken, hashAccessToken, generatePublicId } from './lib/tokens.js';
import { claimEntitlement, ClaimError, markFreeClaimSuccess } from './lib/db.js';
import { createCheckoutSession, verifyStripeSignature } from './lib/stripe.js';
import { handleCheckoutSessionCompleted, WebhookIgnored } from './lib/webhook.js';
import { checkRateLimit, clientIdentifier } from './lib/ratelimit.js';
import { corsHeaders, handlePreflight } from './lib/cors.js';
import { autoIngestDraw, inspectDrawFile } from './lib/auto_ingest.js';
import { processDraw, backfillPrediction, captureFeatures, catchUpPredictions } from './lib/tracking.js';
import { publicSummary, purchaserDetail } from './lib/summary.js';
import { runResearchTick, researchPublic, researchBatchPublic } from './lib/research.js';
import { PLAN_CATALOG, isPurchasablePlan } from './lib/plans.js';
import { generateRecoveryToken, hashRecoveryToken } from './lib/tokens.js';
import { hashEmail, sendRecoveryEmail, normalizeEmail } from './lib/email.js';

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'referrer-policy': 'no-referrer',
      ...extraHeaders,
    },
  });
}

function errorResponse(status, code, message, extraHeaders = {}) {
  // 【重要】内部情報（SQLエラー文・スタックトレース・Stripeの生エラー等）を絶対にそのまま返さない
  return json({ error: { code, message } }, status, extraHeaders);
}

const PREDICTION_SCOPE = 'PERMANENT_TRACKING';

function frontendBase(env) {
  return env.FRONTEND_BASE_URL || 'https://ai-hunter.jp';
}

async function handleCheckoutCreate(request, env, cors) {
  // 【FREE PUBLIC BETA】公開UIの購入導線だけでなく、このAPI自体も
  // 環境変数フラグで休眠させる。Stripe/Webhook/商品/既存データは
  // 一切削除せず、フラグを外すだけで即座に有料再開できる状態を温存する。
  // 未設定時は既存(有料)挙動のまま(=設定し忘れても安全側に倒れる)。
  if (env.PAID_CHECKOUT_DISABLED === 'true') {
    return errorResponse(
      503,
      'paid_checkout_disabled',
      '現在FREE PUBLIC BETA期間中のため、有料購入の受付を一時休止しています',
      cors
    );
  }

  const rl = await checkRateLimit(
    env.DB,
    { key: `checkout:${clientIdentifier(request)}`, limit: 10, windowSeconds: 60 }
  );
  if (!rl.allowed) return errorResponse(429, 'rate_limited', 'しばらくしてから再度お試しください', cors);

  let body;
  try {
    body = await request.json();
  } catch {
    return errorResponse(400, 'invalid_body', 'リクエストボディが不正です', cors);
  }
  const planCode = body?.plan_code;
  // 'free'（無料枠専用）とレガシー'single'（販売終了）はカタログ上に存在するが
  // Stripe決済の対象ではない。購入可能(pack5/10/30/50)のみ受け付ける。
  if (!isPurchasablePlan(planCode, { allowBulk: env.BULK_PLANS_ENABLED === 'true' })) {
    return errorResponse(400, 'invalid_plan_code', 'plan_codeが不正です', cors);
  }
  const plan = PLAN_CATALOG[planCode];

  const plainToken = generateClaimToken();
  const tokenHash = await hashClaimToken(plainToken);
  // マイ予測（購入者本人による後日の再閲覧）用のアクセストークン。
  // claim_tokenとは別の秘密（1回きりの受け取り権 vs 何度でも見返せる鍵）。
  const plainAccessToken = generateAccessToken();
  const accessTokenHash = await hashAccessToken(plainAccessToken);
  const intentPublicId = generatePublicId('intent');

  await env.DB.prepare(
    `INSERT INTO purchase_intents (intent_public_id, plan_code, claim_token_hash, access_token_hash, status)
     VALUES (?, ?, ?, ?, 'pending')`
  )
    .bind(intentPublicId, planCode, tokenHash, accessTokenHash)
    .run();

  const base = frontendBase(env);
  // claim_token・access_tokenはどちらもURLのfragmentに埋める
  // （サーバーログ・Referer等に残らないため）。
  // session_idはStripeのプレースホルダーで置換される（クエリ側）。
  const successUrl = `${base}/loto6/result/?session_id={CHECKOUT_SESSION_ID}#claim=${plainToken}&access=${plainAccessToken}`;
  const cancelUrl = `${base}/loto6/?checkout=cancelled`;

  let session;
  try {
    session = await createCheckoutSession(env, {
      intentPublicId,
      planCode,
      amount: plan.amount,
      productName: `LOTO6 AI PREDICTION（${plan.label}）`,
      successUrl,
      cancelUrl,
    });
  } catch (err) {
    // Stripe側のエラー詳細は外へ出さない
    return errorResponse(502, 'checkout_session_failed', '決済セッションの作成に失敗しました', cors);
  }

  await env.DB.prepare(`UPDATE purchase_intents SET stripe_checkout_session_id = ? WHERE intent_public_id = ?`)
    .bind(session.id, intentPublicId)
    .run();

  return json(
    {
      plan_code: planCode,
      amount: plan.amount,
      allowed_predictions: plan.allowed_predictions,
      currency: 'jpy',
      claim_token: plainToken, // ブラウザへ平文で返すのはこの1回だけ
      access_token: plainAccessToken, // 同じくこの1回だけ（以後はブラウザ側localStorage等で保持）
      checkout_url: session.url,
    },
    200,
    cors
  );
}

async function handlePurchaseStatus(request, env, cors) {
  const url = new URL(request.url);
  const sessionId = url.searchParams.get('session_id');
  if (!sessionId) return errorResponse(400, 'missing_session_id', 'session_idが必要です', cors);

  const intent = await env.DB.prepare(
    `SELECT status FROM purchase_intents WHERE stripe_checkout_session_id = ?`
  )
    .bind(sessionId)
    .first();

  if (!intent) return json({ status: 'pending' }, 200, cors); // Webhookがまだ届いていない可能性

  const statusMap = { pending: 'pending', fulfilled: 'ready', expired: 'failed' };
  // 【重要】claim_token・予測数字・Stripe内部IDは絶対に含めない
  return json({ status: statusMap[intent.status] || 'pending' }, 200, cors);
}

async function handleStripeWebhook(request, env) {
  const rawBody = await request.text();
  const sigHeader = request.headers.get('stripe-signature');
  const verification = await verifyStripeSignature(rawBody, sigHeader, env.STRIPE_WEBHOOK_SECRET);
  if (!verification.valid) {
    // 署名やbody本文はログに出さない。理由コードのみ。
    console.error('stripe webhook signature rejected:', verification.reason);
    return errorResponse(400, 'invalid_signature', 'signature verification failed');
  }

  let event;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return errorResponse(400, 'invalid_json', 'invalid payload');
  }

  try {
    if (event.type === 'checkout.session.completed') {
      await handleCheckoutSessionCompleted(env.DB, event, env);
    }
    // 対応していないイベント種別は無視して200を返す（Stripeの再送を止める）
    return json({ received: true });
  } catch (err) {
    if (err instanceof WebhookIgnored) {
      return json({ received: true, ignored: err.reason });
    }
    console.error('stripe webhook processing error (event id only):', event?.id);
    return errorResponse(500, 'internal_error', 'internal error');
  }
}

async function handleClaim(request, env, cors) {
  const rl = await checkRateLimit(
    env.DB,
    { key: `claim:${clientIdentifier(request)}`, limit: 20, windowSeconds: 60 }
  );
  if (!rl.allowed) return errorResponse(429, 'rate_limited', 'しばらくしてから再度お試しください', cors);

  let body;
  try {
    body = await request.json();
  } catch {
    return errorResponse(400, 'invalid_body', 'リクエストボディが不正です', cors);
  }
  const token = body?.claim_token;
  if (!token || typeof token !== 'string') {
    return errorResponse(400, 'missing_token', 'claim_tokenが必要です', cors);
  }

  const tokenHash = await hashClaimToken(token);

  // 【FREE PUBLIC BETA】claimEntitlement()自体は一切変更しない。その直前に
  // 読み取り専用で「このentitlementがFREE PUBLIC BETA由来か
  // (anon_idが設定されているか)」だけを確認しておく。claim成功後、
  // free由来の場合にのみ markFreeClaimSuccess() を呼び、24時間枠を
  // 「entitlement発行時点」ではなく「claimが実際に成功した時点」で
  // 消費する。
  const entRow = await env.DB.prepare(
    `SELECT anon_id FROM purchase_entitlements WHERE claim_token_hash = ?`
  )
    .bind(tokenHash)
    .first();

  try {
    const mode = body?.mode === 'lowoverlap' ? 'lowoverlap' : 'standard'; // 被りにくいモード（既定は従来どおり）
    const result = await claimEntitlement(env.DB, tokenHash, { drawNumber: PREDICTION_SCOPE, mode });
    if (result.outcome === 'created') { for (const p of result.predictions) { await captureFeatures(env.DB, p); await backfillPrediction(env.DB, p.prediction_id); } }
    if (result.outcome === 'created' && entRow && entRow.anon_id) {
      // 【既知の限界・計画書1.4に明記】このmarkFreeClaimSuccess()は、
      // 直前のclaimEntitlement()のD1 batch()確定とは別個の操作である。
      // 万一これが24hトリガーでABORTしても(理論上、/api/free/generate側の
      // SELECTベース事前チェックとの間の極めて小さな時間差でのみ
      // 起こりうる、低頻度・低リスクな既知の限界)、既に確定済みの予測
      // 結果を取り消したり、利用者へのレスポンスを失敗させたりしない。
      // 二重予測の防止自体は、entitlement発行時点の部分UNIQUEインデックス
      // (idx_one_active_free_entitlement_per_anon)が別途保証している。
      try {
        await markFreeClaimSuccess(env.DB, entRow.anon_id, new Date().toISOString());
      } catch (lockErr) {
        console.error('markFreeClaimSuccess failed (non-fatal, known edge case):', lockErr.message);
      }
    }
    return json({ outcome: result.outcome, predictions: result.predictions }, 200, cors);
  } catch (err) {
    if (err instanceof ClaimError) {
      if (err.code === 'invalid_token') return errorResponse(404, 'invalid_token', '無効なclaim_tokenです', cors);
      if (err.code === 'retry_exhausted')
        return errorResponse(503, 'retry_exhausted', '現在混み合っています。しばらくしてから再度お試しください', cors);
    }
    return errorResponse(500, 'internal_error', '内部エラーが発生しました', cors);
  }
}

const FREE_ANON_ID_MIN_LEN = 8;
const FREE_ANON_ID_MAX_LEN = 128;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

function isValidAnonId(anonId) {
  return (
    typeof anonId === 'string' &&
    anonId.length >= FREE_ANON_ID_MIN_LEN &&
    anonId.length <= FREE_ANON_ID_MAX_LEN &&
    /^[A-Za-z0-9_-]+$/.test(anonId)
  );
}

/**
 * 【FREE PUBLIC BETA】匿名ユーザー(anon_id、ブラウザlocalStorage由来の
 * crypto.randomUUID())が24時間に1回、無料でclaim_tokenを受け取れる。
 * ここでは「entitlementの発行」だけを行い、実際の6数字の生成・保存は
 * 既存の /api/predictions/claim (claimEntitlement()、変更禁止)が担う。
 *
 * 【二重発行の防止(mechanism B)】同一anon_idの未消費(active)
 * entitlementは、migrations/0007のidx_one_active_free_entitlement_per_anon
 * (部分UNIQUEインデックス)により、DB自身が同時に1つまでしか許さない。
 * 既に未消費のentitlementが存在する場合(発行後・claim実行前の通信断等)は
 * 新規に発行せず、同じ行のclaim_token_hashだけをローテーションして
 * 返す(平文claim_tokenはDBに保存しないため、元のトークンをそのまま
 * 再送することはできない。handleRecoverRedeemと同じ「ローテーションに
 * よる復旧」設計を踏襲する)。これにより、payment/entitlementの二重作成
 * は一切発生しない。
 *
 * 【24時間ルールの一次チェック】ここでのSELECTベースの判定は
 * 利用者へわかりやすいエラーを返すためのベストエフォートであり、
 * 原子性の最終防衛線ではない。24時間枠が実際に「原子的に」消費される
 * のは、claim成功後にhandleClaim()から呼ばれるmarkFreeClaimSuccess()
 * (DBのBEFORE UPDATEトリガーによるRAISE ABORT)によってのみである。
 */
async function handleFreeGenerate(request, env, cors) {
  // BOT・連打対策(補助的な第二防衛線。第一防衛線はCloudflareダッシュボードの
  // Rate Limiting Rules、README「人間が設定する項目」参照)。IP単位とanon_id
  // 単位の両方で制限する(checkout/create・claimと同じ考え方)。
  const rlIp = await checkRateLimit(
    env.DB,
    { key: `free-generate-ip:${clientIdentifier(request)}`, limit: 10, windowSeconds: 60 }
  );
  if (!rlIp.allowed) return errorResponse(429, 'rate_limited', 'しばらくしてから再度お試しください', cors);

  let body;
  try {
    body = await request.json();
  } catch {
    return errorResponse(400, 'invalid_body', 'リクエストボディが不正です', cors);
  }
  const anonId = body?.anon_id;
  if (!isValidAnonId(anonId)) {
    return errorResponse(400, 'invalid_anon_id', 'anon_idが不正です', cors);
  }

  const rlAnon = await checkRateLimit(
    env.DB,
    { key: `free-generate-anon:${anonId}`, limit: 10, windowSeconds: 60 }
  );
  if (!rlAnon.allowed) return errorResponse(429, 'rate_limited', 'しばらくしてから再度お試しください', cors);

  const nowIso = new Date().toISOString();

  const lock = await env.DB.prepare(`SELECT last_success_at FROM free_generation_locks WHERE anon_id = ?`)
    .bind(anonId)
    .first();
  if (lock) {
    const elapsedMs = Date.parse(nowIso) - Date.parse(lock.last_success_at);
    if (elapsedMs < ONE_DAY_MS) {
      const nextAvailableAt = new Date(Date.parse(lock.last_success_at) + ONE_DAY_MS).toISOString();
      return json(
        { error: { code: 'free_limit_not_elapsed', message: '無料枠は24時間に1回までです', next_available_at: nextAvailableAt } },
        429,
        cors
      );
    }
  }

  const plainToken = generateClaimToken();
  const tokenHash = await hashClaimToken(plainToken);

  const existing = await env.DB.prepare(
    `SELECT id, allowed_predictions FROM purchase_entitlements WHERE anon_id = ? AND status = 'active'`
  )
    .bind(anonId)
    .first();

  if (existing) {
    await env.DB.prepare(`UPDATE purchase_entitlements SET claim_token_hash = ? WHERE id = ? AND status = 'active'`)
      .bind(tokenHash, existing.id)
      .run();
    return json(
      { outcome: 'recovered', claim_token: plainToken, plan_code: 'free', allowed_predictions: existing.allowed_predictions },
      200,
      cors
    );
  }

  const paymentPublicId = generatePublicId('payment');
  const entitlementPublicId = generatePublicId('entitlement');

  const paymentInsert = await env.DB.prepare(
    `INSERT INTO payments (payment_public_id, plan_code, amount, currency, payment_status, paid_at) VALUES (?, 'free', 0, 'jpy', 'paid', ?)`
  )
    .bind(paymentPublicId, nowIso)
    .run();
  const paymentId = paymentInsert.meta.last_row_id;

  try {
    await env.DB.prepare(
      `INSERT INTO purchase_entitlements (entitlement_public_id, payment_id, allowed_predictions, status, claim_token_hash, anon_id) VALUES (?, ?, 1, 'active', ?, ?)`
    )
      .bind(entitlementPublicId, paymentId, tokenHash, anonId)
      .run();
  } catch (err) {
    // 【mechanism Bの衝突】同時に届いた別リクエストが、同じanon_idで先に
    // active entitlementを作成した(idx_one_active_free_entitlement_per_anon)。
    // 上で作成したpaymentsの行は削除しない(既存データを削除しない方針を
    // 優先する。amount=0の空振り行として残るだけで実害はない)。
    // 勝者のentitlementを読み直し、claim_token_hashだけをローテーションして
    // 返す(＝復旧と全く同じ扱い。payment/entitlementの二重作成は発生しない)。
    const winner = await env.DB.prepare(
      `SELECT id, allowed_predictions FROM purchase_entitlements WHERE anon_id = ? AND status = 'active'`
    )
      .bind(anonId)
      .first();
    if (!winner) {
      return errorResponse(500, 'internal_error', '内部エラーが発生しました', cors);
    }
    await env.DB.prepare(`UPDATE purchase_entitlements SET claim_token_hash = ? WHERE id = ? AND status = 'active'`)
      .bind(tokenHash, winner.id)
      .run();
    return json(
      { outcome: 'recovered', claim_token: plainToken, plan_code: 'free', allowed_predictions: winner.allowed_predictions },
      200,
      cors
    );
  }

  return json({ outcome: 'created', claim_token: plainToken, plan_code: 'free', allowed_predictions: 1 }, 200, cors);
}

/**
 * 初回5予測の無料提供（一人一回・anon_id単位）。決済(Stripe)は使わない。
 * 金額0・plan_code='pack5'・5予測のentitlementを1つ発行し、実際の数字生成は既存の
 * /api/predictions/claim(claimEntitlement)が行う。付与の記録(welcome_grants)・payments・
 * purchase_entitlementsは、1つのbatch(=1トランザクション)で作るため、途中失敗でも半端に残らない。
 * 同時に2回届いても、welcome_grantsのPRIMARY KEYで片方が必ず失敗する。
 * 売上と混ざらないよう、無料分は amount=0 で必ず区別できる。
 */
async function handleWelcomeGenerate(request, env, cors) {
  const rlIp = await checkRateLimit(env.DB, { key: `welcome-ip:${clientIdentifier(request)}`, limit: 10, windowSeconds: 60 });
  if (!rlIp.allowed) return errorResponse(429, 'rate_limited', 'しばらくしてから再度お試しください', cors);
  let body;
  try { body = await request.json(); } catch { return errorResponse(400, 'invalid_body', 'リクエストボディが不正です', cors); }
  const anonId = body?.anon_id;
  if (!isValidAnonId(anonId)) return errorResponse(400, 'invalid_anon_id', 'anon_idが不正です', cors);
  const rlAnon = await checkRateLimit(env.DB, { key: `welcome-anon:${anonId}`, limit: 10, windowSeconds: 60 });
  if (!rlAnon.allowed) return errorResponse(429, 'rate_limited', 'しばらくしてから再度お試しください', cors);

  const plainToken = generateClaimToken();
  const tokenHash = await hashClaimToken(plainToken);
  const nowIso = new Date().toISOString();

  // 付与済みで、まだ受け取っていない(active)場合：通信断からの復旧。新しい受け取りキーに差し替えて返す
  const active = await env.DB.prepare(`SELECT id, allowed_predictions FROM purchase_entitlements WHERE anon_id = ? AND status = 'active'`).bind(anonId).first();
  if (active) {
    if (active.allowed_predictions !== 5) return errorResponse(409, 'other_entitlement_active', '別の受け取りが残っています', cors);
    await env.DB.prepare(`UPDATE purchase_entitlements SET claim_token_hash = ? WHERE id = ? AND status = 'active'`).bind(tokenHash, active.id).run();
    return json({ outcome: 'recovered', claim_token: plainToken, plan_code: 'pack5', allowed_predictions: 5, welcome: true }, 200, cors);
  }
  const used = await env.DB.prepare(`SELECT anon_id FROM welcome_grants WHERE anon_id = ?`).bind(anonId).first();
  if (used) return errorResponse(409, 'welcome_already_used', '初回無料は、すでにご利用済みです', cors);

  const paymentPublicId = generatePublicId('payment');
  const entitlementPublicId = generatePublicId('entitlement');
  try {
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO welcome_grants (anon_id, granted_at) VALUES (?, ?)`).bind(anonId, nowIso),
      env.DB.prepare(`INSERT INTO payments (payment_public_id, plan_code, amount, currency, payment_status, paid_at) VALUES (?, 'pack5', 0, 'jpy', 'paid', ?)`).bind(paymentPublicId, nowIso),
      env.DB.prepare(`INSERT INTO purchase_entitlements (entitlement_public_id, payment_id, allowed_predictions, status, claim_token_hash, anon_id) VALUES (?, (SELECT id FROM payments WHERE payment_public_id = ?), 5, 'active', ?, ?)`).bind(entitlementPublicId, paymentPublicId, tokenHash, anonId),
    ]);
  } catch (err) {
    // 同時リクエストで、先に付与された(PRIMARY KEY / active一意制約に衝突)
    return errorResponse(409, 'welcome_already_used', '初回無料は、すでにご利用済みです', cors);
  }
  return json({ outcome: 'created', claim_token: plainToken, plan_code: 'pack5', allowed_predictions: 5, welcome: true }, 200, cors);
}

/**
 * 購入者専用「マイ予測」。access_token（256bit乱数の秘密値）を持つ本人だけが、
 * その1回の購入（payment）に紐づく全予測・Permanent Tracking結果を
 * 何度でも再閲覧できる。URLクエリではなくPOST bodyでtokenを受け取ることで、
 * サーバーログ・Referer等に平文tokenが残らないようにする（claim同様）。
 * D1が正本：ここで返す内容はすべて都度D1から読み直したものであり、
 * ブラウザ側（localStorage等）のキャッシュには一切依存しない。
 */
async function handleMyPredictions(request, env, cors) {
  const rl = await checkRateLimit(
    env.DB,
    { key: `my-predictions:${clientIdentifier(request)}`, limit: 20, windowSeconds: 60 }
  );
  if (!rl.allowed) return errorResponse(429, 'rate_limited', 'しばらくしてから再度お試しください', cors);

  let body;
  try {
    body = await request.json();
  } catch {
    return errorResponse(400, 'invalid_body', 'リクエストボディが不正です', cors);
  }
  const token = body?.access_token;
  if (!token || typeof token !== 'string') {
    return errorResponse(400, 'missing_token', 'access_tokenが必要です', cors);
  }

  const tokenHash = await hashAccessToken(token);

  const payment = await env.DB.prepare(
    `SELECT id, payment_public_id, plan_code, amount, paid_at FROM payments WHERE access_token_hash = ?`
  )
    .bind(tokenHash)
    .first();

  // 【重要】他人の購入を推測・列挙できないよう、「見つからない」ことの理由は
  // 一切区別しない（存在しないtoken／未決済／他人のtoken、すべて同じ404）。
  if (!payment) {
    return errorResponse(404, 'not_found', '該当する購入情報が見つかりません', cors);
  }

  const { results } = await env.DB.prepare(
    `SELECT p.prediction_id, p.display_sequence, p.prediction_index,
            p.number_1, p.number_2, p.number_3, p.number_4, p.number_5, p.number_6,
            p.generated_at, p.algorithm_version, p.record_hash,
            s.checked_draw_count, s.best_main_match_count, s.best_bonus_match,
            s.best_equivalent_rank, s.days_to_best, s.draws_to_best,
            d.draw_number AS best_draw_number
     FROM predictions p
     LEFT JOIN prediction_tracking_summary s ON s.prediction_id = p.prediction_id
     LEFT JOIN lottery_draws d ON d.draw_id = s.best_draw_id
     WHERE p.payment_id = ?
     ORDER BY p.prediction_index ASC`
  )
    .bind(payment.id)
    .all();

  const predictions = results.map((r) => ({
    prediction_id: r.prediction_id,
    display_id: '#' + String(r.display_sequence).padStart(6, '0'),
    numbers: [r.number_1, r.number_2, r.number_3, r.number_4, r.number_5, r.number_6],
    generated_at: r.generated_at,
    algorithm_version: r.algorithm_version,
    record_hash: r.record_hash,
    tracking: {
      checked_draw_count: r.checked_draw_count || 0,
      best_main_match_count: r.best_main_match_count || 0,
      best_bonus_match: !!r.best_bonus_match,
      best_equivalent_rank: r.best_equivalent_rank,
      best_draw_number: r.best_draw_number,
      days_to_best: r.days_to_best,
      draws_to_best: r.draws_to_best,
    },
  }));

  return json(
    {
      payment_public_id: payment.payment_public_id,
      plan_code: payment.plan_code,
      amount: payment.amount,
      purchased_at: payment.paid_at,
      purchase_count: predictions.length,
      predictions,
    },
    200,
    cors
  );
}

/**
 * 【段1追加】購入者本人だけが見られる、個別予測の追跡詳細。
 * access_token（購入の鍵）で本人確認し、その購入に属する予測だけを返す。
 * 他人の予測・存在しない予測・不正なtokenは、すべて同じ404（区別しない）。
 */
async function handleMyPredictionDetail(request, env, cors) {
  const rl = await checkRateLimit(
    env.DB,
    { key: `my-predictions-detail:${clientIdentifier(request)}`, limit: 30, windowSeconds: 60 }
  );
  if (!rl.allowed) return errorResponse(429, 'rate_limited', 'しばらくしてから再度お試しください', cors);

  let body;
  try {
    body = await request.json();
  } catch {
    return errorResponse(400, 'invalid_body', 'リクエストボディが不正です', cors);
  }
  const token = body?.access_token;
  const predictionId = body?.prediction_id;
  if (!token || typeof token !== 'string') {
    return errorResponse(400, 'missing_token', 'access_tokenが必要です', cors);
  }
  if (!predictionId || typeof predictionId !== 'string' || predictionId.length > 64) {
    return errorResponse(400, 'missing_prediction_id', 'prediction_idが必要です', cors);
  }

  const tokenHash = await hashAccessToken(token);
  const payment = await env.DB.prepare(`SELECT id FROM payments WHERE access_token_hash = ?`)
    .bind(tokenHash)
    .first();
  if (!payment) return errorResponse(404, 'not_found', '該当する購入情報が見つかりません', cors);

  const detail = await purchaserDetail(env.DB, payment.id, predictionId);
  if (!detail) return errorResponse(404, 'not_found', '該当する購入情報が見つかりません', cors);
  return json(detail, 200, cors);
}

/** 【段1追加】認証不要の全体追跡成績（集計のみ）。個別の予測数字は含まない。 */
async function handlePublicSummary(env, cors) {
  return json(await publicSummary(env.DB), 200, cors);
}

const RECOVERY_TOKEN_TTL_MS = 30 * 60 * 1000; // 30分・単回使用

/**
 * 「購入者は予測をずっと見られる」を、localStorageの生存だけに依存させない
 * ための復旧フロー・その1：メールアドレスを受け取り、該当する購入が
 * あれば復旧リンクを送る。
 *
 * 【重要：enumeration対策】そのメールアドレス宛の購入が実在するか否かで
 * 応答を変えない。常に同じ200応答を返し、実際に一致があった場合だけ
 * 裏で復旧メールを送信する。
 */
async function handleRecoverRequest(request, env, cors) {
  const rl = await checkRateLimit(env.DB, { key: `recover:${clientIdentifier(request)}`, limit: 5, windowSeconds: 60 });
  if (!rl.allowed) return errorResponse(429, 'rate_limited', 'しばらくしてから再度お試しください', cors);

  let body;
  try {
    body = await request.json();
  } catch {
    return errorResponse(400, 'invalid_body', 'リクエストボディが不正です', cors);
  }
  const email = normalizeEmail(body?.email);
  const GENERIC_RESPONSE = {
    message:
      '該当する購入情報が見つかった場合、確認用のリンクをそのメールアドレス宛にお送りしました（数分経っても届かない場合は、購入時と同じメールアドレスかご確認ください）。',
  };
  if (!email || !email.includes('@')) {
    return errorResponse(400, 'invalid_email', 'メールアドレスの形式が正しくありません', cors);
  }

  // 同一メール宛への連投を防ぐ（IPだけでなくメール単位でも制限する）。
  const rlEmail = await checkRateLimit(env.DB, { key: `recover-email:${email}`, limit: 3, windowSeconds: 600 });
  if (!rlEmail.allowed) return json(GENERIC_RESPONSE, 200, cors); // enumeration対策のため429にせず通常応答で静かに打ち切る

  let emailHash;
  try {
    emailHash = await hashEmail(env, email);
  } catch (err) {
    // EMAIL_HASH_SECRET未設定など。復旧機能を使えないだけで、他機能には影響させない。
    console.error('recover request: hashEmail failed:', err.message);
    return json(GENERIC_RESPONSE, 200, cors);
  }

  const matched = await env.DB.prepare(`SELECT COUNT(*) AS c FROM payments WHERE customer_email_hash = ?`).bind(emailHash).first();
  if (!matched || !matched.c) {
    return json(GENERIC_RESPONSE, 200, cors); // 存在しなくても同じ応答（列挙対策）
  }

  const plainToken = generateRecoveryToken();
  const tokenHash = await hashRecoveryToken(plainToken);
  const nowMs = Date.now();
  const expiresAt = new Date(nowMs + RECOVERY_TOKEN_TTL_MS).toISOString();
  await env.DB.prepare(
    `INSERT INTO recovery_requests (recovery_token_hash, customer_email_hash, expires_at) VALUES (?,?,?)`
  )
    .bind(tokenHash, emailHash, expiresAt)
    .run();

  const recoveryUrl = `${frontendBase(env)}/loto6/my/?recover=${encodeURIComponent(plainToken)}`;
  try {
    await sendRecoveryEmail(env, { to: email, recoveryUrl });
  } catch (err) {
    // メール送信基盤(Cloudflare Email Workers等)が本番でまだ設定されていない
    // 場合でも、enumeration対策のため応答は変えない。ログにのみ残す。
    console.error('recover request: sendRecoveryEmail failed:', err.message);
  }

  return json(GENERIC_RESPONSE, 200, cors);
}

/**
 * 復旧フロー・その2：メールで受け取ったrecovery_token(平文・単回限り)を
 * 引き換えに、そのメールアドレスに紐づく全購入のaccess_tokenを
 * 「新規に発行し直して」返す。
 *
 * 【重要】access_tokenの平文はサーバーに保存していない(ハッシュのみ保持)
 * ため、元のaccess_tokenをそのまま返すことはできない。安全のため、
 * 復旧のたびに新しいaccess_tokenへローテーションする（旧トークンは
 * 以後使えなくなる。パスワードリセットで既存セッションが失効するのと
 * 同じ考え方）。
 */
async function handleRecoverRedeem(request, env, cors) {
  const rl = await checkRateLimit(env.DB, { key: `recover-redeem:${clientIdentifier(request)}`, limit: 20, windowSeconds: 60 });
  if (!rl.allowed) return errorResponse(429, 'rate_limited', 'しばらくしてから再度お試しください', cors);

  let body;
  try {
    body = await request.json();
  } catch {
    return errorResponse(400, 'invalid_body', 'リクエストボディが不正です', cors);
  }
  const token = body?.recovery_token;
  if (!token || typeof token !== 'string') {
    return errorResponse(400, 'missing_token', 'recovery_tokenが必要です', cors);
  }

  const tokenHash = await hashRecoveryToken(token);
  const nowIso = new Date().toISOString();
  const reqRow = await env.DB.prepare(
    `SELECT * FROM recovery_requests WHERE recovery_token_hash = ? AND used_at IS NULL AND expires_at > ?`
  )
    .bind(tokenHash, nowIso)
    .first();

  // 【重要】無効・期限切れ・使用済み・存在しない、すべて同じ404にする（列挙対策）。
  if (!reqRow) {
    return errorResponse(404, 'not_found', 'このリンクは無効か、有効期限が切れています', cors);
  }

  const markUsed = await env.DB.prepare(
    `UPDATE recovery_requests SET used_at = ? WHERE id = ? AND used_at IS NULL`
  )
    .bind(nowIso, reqRow.id)
    .run();
  if (!markUsed.meta.changes) {
    // 同時に2回redeemされた（競合）。単回使用を厳密に守るため、後勝ちは拒否する。
    return errorResponse(404, 'not_found', 'このリンクは無効か、有効期限が切れています', cors);
  }

  const { results: payments } = await env.DB.prepare(
    `SELECT id, payment_public_id, plan_code FROM payments WHERE customer_email_hash = ? ORDER BY id ASC`
  )
    .bind(reqRow.customer_email_hash)
    .all();

  const issued = [];
  for (const p of payments) {
    const newAccessToken = generateAccessToken();
    const newAccessTokenHash = await hashAccessToken(newAccessToken);
    await env.DB.prepare(`UPDATE payments SET access_token_hash = ? WHERE id = ?`).bind(newAccessTokenHash, p.id).run();
    issued.push({ payment_public_id: p.payment_public_id, plan_code: p.plan_code, access_token: newAccessToken });
  }

  return json({ payments: issued }, 200, cors);
}

async function handleDrawIngest(request,env,cors={}){
 const auth=request.headers.get('authorization'); if(!env.DRAW_INGEST_SECRET||auth!==`Bearer ${env.DRAW_INGEST_SECRET}`)return errorResponse(401,'unauthorized','unauthorized',cors); let b;try{b=await request.json()}catch{return errorResponse(400,'invalid_body','invalid body',cors)}
 const nums=[...(b.numbers||[])].map(Number).sort((a,b)=>a-b); if(nums.length!==6||new Set(nums).size!==6||nums[0]<1||nums[5]>43||!Number.isInteger(Number(b.bonus_number))||nums.includes(Number(b.bonus_number))||Number(b.bonus_number)<1||Number(b.bonus_number)>43)return errorResponse(400,'invalid_draw','invalid draw',cors);
 const drawNumber=Number(b.draw_number); if(!Number.isInteger(drawNumber)||drawNumber<1||!/^\d{4}-\d{2}-\d{2}$/.test(String(b.draw_date||'')))return errorResponse(400,'invalid_draw','invalid draw',cors);
 const drawId=b.draw_id||`loto6-${drawNumber}`;
 // 登録した結果は後から直せないため、「直前の回の次の番号」以外、または既に登録済みの回は、登録しない（確認用dry_runも可）
 const last=await env.DB.prepare('SELECT MAX(draw_number) AS m FROM lottery_draws').first(); const m=last&&last.m;
 const exists=await env.DB.prepare('SELECT draw_number FROM lottery_draws WHERE draw_id=? OR draw_number=?').bind(drawId,drawNumber).first();
 if(exists)return json({already_exists:true,draw_id:drawId},200,cors);
 if(m&&drawNumber!==m+1)return json({error:{code:'not_next_draw',message:'expected_next',expected:m+1}},409,cors);
 if(b.dry_run)return json({dry_run:true,ok:true,draw_id:drawId,expected:m?m+1:null},200,cors);
 await env.DB.prepare(`INSERT OR IGNORE INTO lottery_draws(draw_id,draw_number,draw_date,n1,n2,n3,n4,n5,n6,bonus_number,source) VALUES(?,?,?,?,?,?,?,?,?,?,?)`).bind(drawId,drawNumber,b.draw_date,...nums,Number(b.bonus_number),String(b.source||'manual_admin')).run(); const out=await processDraw(env.DB,drawId); return json({draw_id:drawId,...out},200,cors);
}

// 自動取り込みの診断（登録はしない）。合言葉（DRAW_INGEST_SECRET）が必要
async function handleIngestCheck(request, env, cors = {}) {
  const auth = request.headers.get('authorization');
  if (!env.DRAW_INGEST_SECRET || auth !== `Bearer ${env.DRAW_INGEST_SECRET}`) return errorResponse(401, 'unauthorized', 'unauthorized', cors);
  const r = await inspectDrawFile(env.DB, Date.now());
  return json({ ...r, auto_ingest_enabled: env.AUTO_INGEST_ENABLED === 'true' }, 200, cors);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname } = url;

    const preflight = handlePreflight(env, request);
    if (preflight) return preflight;
    const cors = corsHeaders(env, request);

    try {
      // Stripe webhookはCORS対象外（Stripeサーバーからのサーバー間通信のため）
      if (request.method === 'POST' && pathname === '/api/stripe/webhook') {
        return await handleStripeWebhook(request, env);
      }
      if (request.method === 'POST' && pathname === '/api/checkout/create') {
        return await handleCheckoutCreate(request, env, cors);
      }
      if (request.method === 'POST' && pathname === '/api/free/generate') {
        // 24時間1口の無料枠は、画面からも外してあるため、サーバー側も既定で閉じる（FREE_DAILY_ENABLED='true'の時だけ開く）
        if (env.FREE_DAILY_ENABLED !== 'true') return errorResponse(410, 'free_daily_closed', 'この無料枠は現在提供していません', cors);
        return await handleFreeGenerate(request, env, cors);
      }
      if (request.method === 'GET' && pathname === '/api/purchases/status') {
        return await handlePurchaseStatus(request, env, cors);
      }
      if (request.method === 'POST' && pathname === '/api/welcome/generate') {
        return await handleWelcomeGenerate(request, env, cors);
      }
      if (request.method === 'POST' && pathname === '/api/predictions/claim') {
        return await handleClaim(request, env, cors);
      }
      if (request.method === 'POST' && pathname === '/api/my-predictions') {
        return await handleMyPredictions(request, env, cors);
      }
      if (request.method === 'POST' && pathname === '/api/my-predictions/detail') {
        return await handleMyPredictionDetail(request, env, cors);
      }
      if (request.method === 'GET' && pathname === '/api/public/summary') {
        return await handlePublicSummary(env, cors);
      }
      // 研究用（購入データとは完全に別の表。集計と、採点済みバッチの詳細のみ）
      if (request.method === 'GET' && pathname === '/api/public/research') {
        return json(await researchPublic(env.DB), 200, cors);
      }
      if (request.method === 'GET' && pathname.startsWith('/api/public/research/batch/')) {
        const id = decodeURIComponent(pathname.slice('/api/public/research/batch/'.length));
        const detail = /^[0-9a-f-]{36}$/i.test(id) ? await researchBatchPublic(env.DB, id) : null;
        return detail ? json(detail, 200, cors) : errorResponse(404, 'not_found', 'not found', cors);
      }
      if (request.method === 'POST' && pathname === '/api/my-predictions/recover') {
        return await handleRecoverRequest(request, env, cors);
      }
      if (request.method === 'POST' && pathname === '/api/my-predictions/recover/redeem') {
        return await handleRecoverRedeem(request, env, cors);
      }
      // 閉鎖：個別の予測数字・個別の追跡は、購入者本人だけが見られる。公開は集計（/api/public/*）のみ
      if (
        pathname === '/api/history' || pathname.startsWith('/api/history/') ||
        pathname === '/api/tracking' || pathname.startsWith('/api/tracking/') ||
        pathname === '/api/stats' || pathname === '/api/research/stats'
      ) {
        return errorResponse(410, 'gone', 'この公開APIは終了しました。集計は /api/public/summary と /api/public/research をご利用ください', cors);
      }
      if (request.method === 'POST' && pathname === '/api/admin/ingest-check') { return await handleIngestCheck(request, env, cors); }
      if (request.method === 'POST' && pathname === '/api/admin/draws') { return await handleDrawIngest(request,env,cors); }
      return errorResponse(404, 'not_found', 'not found', cors);
    } catch (err) {
      return errorResponse(500, 'internal_error', '内部エラーが発生しました', cors);
    }
  },

  /**
   * 定期実行（wrangler.toml の [triggers] crons で有効化）。研究用の自動生成・照合のみ。
   * RESEARCH_ENABLED が 'true' でない限り、何もしない（停止スイッチ／ドライラン）。
   * 購入処理・決済には触れない。失敗しても、研究用だけが止まる。
   */
  async scheduled(event, env, ctx) {
    // 購入済み予測の追いつき判定（追加のみ・既存行は変更しない）。研究記録とは独立。
    ctx.waitUntil(catchUpPredictions(env.DB).catch(() => {}));
    // 当せん番号の自動取り込み（追加のみ）。AUTO_INGEST_ENABLED が 'true' の時だけ動く停止スイッチ付き
    if (env.AUTO_INGEST_ENABLED === 'true') {
      ctx.waitUntil(autoIngestDraw(env.DB, (event && event.scheduledTime) || Date.now()).catch(() => {}));
    }
    if (env.RESEARCH_ENABLED !== 'true') return;
    ctx.waitUntil(
      runResearchTick(env.DB, new Date((event && event.scheduledTime) || Date.now())).catch(() => {})
    );
  },
};
