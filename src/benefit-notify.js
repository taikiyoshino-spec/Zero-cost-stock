/**
 * 優待の有効期限が近づいたときの LINE 通知
 *
 * 毎朝 1 回（Cron Trigger）、残り日数がちょうど NOTIFY_DAYS のどれかになった優待をまとめて 1 通で知らせる。
 * 毎日送ると LINE の無料枠（月 200 通）を圧迫し、通知にも慣れてしまうので節目の日だけにしている。
 */

import { sendLine } from './onkabu-notify.js';
import { todayJst } from './benefit-expiry.js';

export const NOTIFY_DAYS = [30, 7, 3, 1, 0];

const DAY_MS = 24 * 60 * 60 * 1000;

/** "YYYY-MM-DD" 同士の日数差（期限 - 今日） */
export function daysLeft(expiresAt, today) {
  const a = Date.parse(`${expiresAt}T00:00:00Z`);
  const b = Date.parse(`${today}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return null;
  return Math.round((a - b) / DAY_MS);
}

const md = s => `${+s.slice(5, 7)}/${+s.slice(8, 10)}`;
const leftLabel = d => (d === 0 ? '今日まで' : `残り${d}日`);

/** 期限が近い優待の一覧（残り日数の少ない順）。all なら 0〜30 日のものすべて、そうでなければ節目の日だけ */
export function pickBenefits(benefits, today, { all = false } = {}) {
  return benefits
    .map(b => ({ ...b, days: daysLeft(b.expires_at, today) }))
    .filter(b => b.days != null && (all ? b.days >= 0 && b.days <= 30 : NOTIFY_DAYS.includes(b.days)))
    .sort((a, b) => a.days - b.days || String(a.code).localeCompare(String(b.code)));
}

/** 優待 1 件分の行 */
function benefitLines(b) {
  const head = `${leftLabel(b.days)}（${md(b.expires_at)}） ${b.code} ${b.company_name || ''}`.trim();
  const memo = String(b.memo || '').split('\n').map(s => s.trim()).find(Boolean) || '';
  const detail = [b.tag, memo.length > 40 ? memo.slice(0, 40) + '…' : memo].filter(Boolean).join(' ／ ');
  return detail ? [head, `  ${detail}`] : [head];
}

export function buildBenefitSection(items) {
  const lines = [];
  for (const b of items) lines.push(...benefitLines(b));
  return lines;
}

export function buildBenefitMessage(items, appUrl) {
  const lines = ['【優待の期限が近づいています】', '', ...buildBenefitSection(items)];
  if (appUrl) lines.push('', appUrl);
  return lines.join('\n');
}

/**
 * 毎朝の優待期限チェック。節目の日の優待があれば 1 通送る。
 * @returns {{ today: string, notified: string[], lineError?: string }}
 */
export async function runBenefitCheck(env, now = new Date()) {
  const today = todayJst(now);
  const { results } = await env.DB.prepare(
    'SELECT code, company_name, memo, tag, expires_at FROM benefit_expirations'
  ).all();
  const items = pickBenefits(results, today);
  const out = { today, notified: items.map(b => `${b.code}:${b.expires_at}`) };
  if (items.length === 0) return out;
  try {
    await sendLine(env, buildBenefitMessage(items, env.APP_URL));
  } catch (e) {
    out.lineError = e.message;
    out.notified = [];
  }
  return out;
}

/** 期限が 30 日以内の優待（通知テスト用） */
export async function upcomingBenefits(env, now = new Date()) {
  const { results } = await env.DB.prepare(
    'SELECT code, company_name, memo, tag, expires_at FROM benefit_expirations'
  ).all();
  return pickBenefits(results, todayJst(now), { all: true });
}
