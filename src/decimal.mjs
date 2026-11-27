// 定点十进制运算。输入契约要求十进制字符串，不允许二进制浮点隐式改写。
// 内部统一为 10^12 刻度的 bigint；现金（分）另行使用整数 bigint。
const SCALE = 12;
const FACTOR = 10n ** BigInt(SCALE);

function roundHalf(n, d) {
  // d 为正除数（bigint），按绝对值四舍五入
  if (n === 0n) return 0n;
  const neg = n < 0n;
  const a = neg ? -n : n;
  const q = a / d;
  const r = a % d;
  const out = r * 2n >= d ? q + 1n : q;
  return neg ? -out : out;
}

export class Fixed {
  // n 必须是内部刻度（10^SCALE）下的 bigint；普通整数请走 fixed()
  constructor(n) {
    if (typeof n !== 'bigint') throw new Error('Fixed 仅接受内部刻度 bigint');
    this.n = n;
  }
}

export function fixed(input) {
  if (input instanceof Fixed) return input;
  if (typeof input === 'bigint') return new Fixed(input * FACTOR);
  if (typeof input === 'number') {
    if (!Number.isFinite(input)) throw new Error('非有限数不能转定点十进制');
    return fixed(input.toString());
  }
  if (typeof input !== 'string') throw new Error('不支持的十进制输入: ' + String(input));
  let s = input.trim();
  let neg = false;
  if (s.startsWith('-')) { neg = true; s = s.slice(1); }
  else if (s.startsWith('+')) s = s.slice(1);
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error('非法十进制字符串: ' + input);
  const [int, frac = ''] = s.split('.');
  let n = BigInt(int) * FACTOR;
  if (frac) {
    if (frac.length <= SCALE) n += BigInt(frac.padEnd(SCALE, '0'));
    else {
      const kept = frac.slice(0, SCALE);
      const rest = frac[SCALE];
      let f = BigInt(kept);
      if (Number(rest) >= 5) f += 1n;
      n += f;
    }
  }
  return new Fixed(neg ? -n : n);
}

export function add(a, b) { return new Fixed(fixed(a).n + fixed(b).n); }
export function sub(a, b) { return new Fixed(fixed(a).n - fixed(b).n); }
export function mul(a, b) {
  return new Fixed(roundHalf(fixed(a).n * fixed(b).n, FACTOR));
}
export function div(a, b) {
  const bn = fixed(b).n;
  if (bn === 0n) throw new Error('十进制除零');
  return new Fixed(roundHalf(fixed(a).n * FACTOR, bn));
}
export function neg(a) { return new Fixed(-fixed(a).n); }
export function abs(a) { const n = fixed(a).n; return new Fixed(n < 0n ? -n : n); }
export function cmp(a, b) {
  const x = fixed(a).n, y = fixed(b).n;
  return x === y ? 0 : (x < y ? -1 : 1);
}
export const gt = (a, b) => cmp(a, b) > 0;
export const gte = (a, b) => cmp(a, b) >= 0;
export const lt = (a, b) => cmp(a, b) < 0;
export const lte = (a, b) => cmp(a, b) <= 0;
export const eq = (a, b) => cmp(a, b) === 0;
export function min(a, b) { return lte(a, b) ? fixed(a) : fixed(b); }
export function max(a, b) { return gte(a, b) ? fixed(a) : fixed(b); }

// 量化到指定小数位（half-up，负数按绝对值）。接受 Fixed、十进制字符串或 JS number。
export function quantize(input, decimals) {
  const n = fixed(input).n;
  if (decimals >= SCALE) return new Fixed(n);
  const d = 10n ** BigInt(SCALE - decimals);
  return new Fixed(roundHalf(n, d) * d);
}

export function toString(input, decimals) {
  const n = decimals === undefined ? fixed(input).n : quantize(input, decimals).n;
  const neg = n < 0n;
  const a = neg ? -n : n;
  const int = a / FACTOR;
  let frac = (a % FACTOR).toString().padStart(SCALE, '0');
  if (decimals !== undefined) frac = frac.slice(0, decimals);
  else frac = frac.replace(/0+$/, '');
  const body = frac ? `${int}.${frac}` : `${int}`;
  return neg && a !== 0n ? '-' + body : body;
}

export function toNumber(input) { return Number(toString(fixed(input))); }

// 元（定点）转分（整数 bigint，half-up）
export function yuanToCents(input) {
  const n = fixed(input).n;
  return roundHalf(n * 100n, FACTOR);
}
export function centsToYuan(cents) {
  return new Fixed(BigInt(cents) * FACTOR / 100n);
}
