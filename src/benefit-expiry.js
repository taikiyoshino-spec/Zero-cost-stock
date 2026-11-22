/**
 * 優待の有効期限の予想
 *
 * 同じ銘柄の優待は毎年ほぼ同じ時期が期限になるので、過去に登録した期限から次の期限を予想する。
 * - 直近 2 回の期限が約半年（4〜8 か月）離れていれば年 2 回の優待とみなし、6 か月後
 * - それ以外は 12 か月後
 * - 予想日が今日より前なら、今日以降になるまで同じ間隔で進める
 * あくまで予想なので、画面では券面で確認するよう促す。
 */

const pad = n => String(n).padStart(2, '0');
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function parse(s) {
  if (!DATE_RE.test(String(s ?? ''))) return null;
  const [y, m, d] = s.split('-').map(Number);
  return { y, m, d };
}
const fmt = ({ y, m, d }) => `${y}-${pad(m)}-${pad(d)}`;
const daysInMonth = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();

/** n か月後。月末の日付は月末のまま進める（例: 2/28 → 8/31、5/31 → 11/30） */
export function addMonths(dateStr, n) {
  const p = parse(dateStr);
  if (!p) return null;
  const total = p.y * 12 + (p.m - 1) + n;
  const y = Math.floor(total / 12);
  const m = (total % 12) + 1;
  const last = daysInMonth(y, m);
  const d = p.d === daysInMonth(p.y, p.m) ? last : Math.min(p.d, last);
  return fmt({ y, m, d });
}

function monthsBetween(a, b) {
  const pa = parse(a), pb = parse(b);
  return (pb.y - pa.y) * 12 + (pb.m - pa.m);
}

/** 過去の期限を新しい順に最大 2 件。removeDate（修正前の値）を 1 件除いてから addDate を加える */
export function updateHistory(last, prev, addDate, removeDate = null) {
  const list = [last, prev].filter(d => parse(d));
  if (removeDate) {
    const i = list.indexOf(removeDate);
    if (i >= 0) list.splice(i, 1);
  }
  if (parse(addDate)) list.push(addDate);
  const uniq = [...new Set(list)].sort().reverse();
  return { last: uniq[0] ?? null, prev: uniq[1] ?? null };
}

/** 次の期限の予想（予想できなければ null）。today は "YYYY-MM-DD" */
export function predictNextExpiry(last, prev, today) {
  if (!parse(last)) return null;
  const gap = parse(prev) ? monthsBetween(prev, last) : 12;
  const interval = gap >= 4 && gap <= 8 ? 6 : 12;
  let next = addMonths(last, interval);
  for (let i = 0; i < 50 && parse(today) && next < today; i++) next = addMonths(next, interval);
  return next;
}

/** 日本時間の今日 "YYYY-MM-DD" */
export function todayJst(now = new Date()) {
  return new Date(now.getTime() + 9 * 3600e3).toISOString().slice(0, 10);
}
