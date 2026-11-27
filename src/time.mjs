// 时间一律使用 UTC 毫秒。业务生效时点取载荷字段，不按数组位置推断。
export const MS_PER_DAY = 86_400_000;
export const DAYS_PER_YEAR = 365;

export function ms(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) throw new Error('非法时间: ' + iso);
  return t;
}

// 年按 365 日，保留日内毫秒精度
export function yearFraction(fromMs, toMs) {
  return (toMs - fromMs) / (MS_PER_DAY * DAYS_PER_YEAR);
}

// 到期日历只有日期，按 UTC 当日 00:00 作为失效瞬间
export function expiryInstant(date) {
  return ms(`${date}T00:00:00Z`);
}

export function isVisible(publishedMs, nowMs) {
  return publishedMs <= nowMs;
}

export function withinTtl(publishedMs, nowMs, ttlMs) {
  const age = nowMs - publishedMs;
  return age >= 0 && age <= ttlMs;
}
