/**
 * plans.js
 * ------------------------------------------------------------------
 * 商品カタログ（現行の販売仕様：10予測300円（pack10）のみ。初回のみ5予測を無料＝金額0のpack5として発行）。
 * 商品思想：少額でAI予測を遊び、その予測をPermanent Trackingで継続研究する。
 * 金額・発行予測数はサーバー側のこの1箇所だけで定義し、クライアントからの
 * 指定値は一切信用しない（checkout/create・webhook双方でここを参照する）。
 *
 * 【購入可能プラン】pack5 のみ（purchasable: true）。
 *   pack10 / pack30 / pack50 は販売しない（purchasable:false）。ただし過去にそれらの
 *   プランで発行済みのentitlement・DB行（CHECK制約）との整合性検証のため、
 *   カタログには読み取り専用として残す（checkout/createは受け付けない）。
 *   1決済につき、必ず allowed_predictions 件を「全件成功か全体失敗」で生成する
 *   （claimEntitlement()が1トランザクションで原子的に保存する。部分生成なし）。
 *
 * 【free】FREE PUBLIC BETA専用の無料枠（1予測／24時間）。Stripe対象外。
 *
 * 【single（レガシー・購入不可）】
 *   旧仕様「1予測300円」は販売終了。ただしDB(payments.plan_code等のCHECK制約)と
 *   claimEntitlement()は過去に発行済みのentitlementを検証するため、
 *   既存行の整合性維持の目的に限り、カタログに読み取り専用の1エントリを残す。
 *   purchasable:false のため checkout/create は受け付けず、UIにも出さない。
 *   本番D1に single の行が0件と確認できた場合は、このエントリを削除してよい
 *   （確認SQL: SELECT COUNT(*) FROM payments WHERE plan_code='single';）。
 * ------------------------------------------------------------------
 */
export const PLAN_CATALOG = Object.freeze({
  // 【2026-12-12 変更】販売は pack10（10予測・300円）。pack5 は過去の購入・初回無料(金額0)の履歴整合のため
  // カタログに残すが、販売はしない。
  pack5: Object.freeze({ amount: 300, allowed_predictions: 5, label: '5予測', purchasable: false, bulk: true }), // bulk: テスト環境(BULK_PLANS_ENABLED)でのみ購入可。本番は販売しない
  pack10: Object.freeze({ amount: 300, allowed_predictions: 10, label: '10予測', purchasable: true }),
  pack30: Object.freeze({ amount: 1000, allowed_predictions: 30, label: '30予測', purchasable: false, bulk: true }),
  pack50: Object.freeze({ amount: 1500, allowed_predictions: 50, label: '50予測', purchasable: false, bulk: true }),
  // FREE PUBLIC BETA（新プランの追加のみ。claimEntitlement()が
  // PLAN_CATALOG[payment_plan_code]で整合性検証するため必要）。
  free: Object.freeze({ amount: 0, allowed_predictions: 1, label: '無料AI数字分析（24時間に1回）', purchasable: false }),
  // レガシー（上記コメント参照）。販売不可・読み取り専用。
  single: Object.freeze({ amount: 300, allowed_predictions: 1, label: 'レガシー（販売終了）', purchasable: false }),
});

export function isValidPlanCode(planCode) {
  return Object.prototype.hasOwnProperty.call(PLAN_CATALOG, planCode);
}

/** Stripe Checkoutで販売してよいプランか（free / レガシーsingle は false）。 */
export function isPurchasablePlan(planCode, { allowBulk = false } = {}) {
  if (!isValidPlanCode(planCode)) return false;
  const plan = PLAN_CATALOG[planCode];
  // 既定は pack5 のみ。pack10/30/50 は環境変数 BULK_PLANS_ENABLED='true' のときだけ
  // （本番では設定しない＝販売しない。再開する場合のみ明示的に有効化する）。
  return plan.purchasable === true || (allowBulk === true && plan.bulk === true);
}

/** FREE PUBLIC BETA用のプラン定義への読みやすいエイリアス（PLAN_CATALOG.freeそのもの）。 */
export const FREE_PLAN = PLAN_CATALOG.free;
