// 欧式期权 Black-Scholes（无股息，现金结算，年按365日）。
// 数学计算内部使用浮点，输入原始十进制字符串在报价 basis 中原样保留，
// 输出价格/希腊字母按配置显式量化，不把浮点结果当作输入回写。
import { fixed, toNumber, quantize } from './decimal.mjs';
import { yearFraction, expiryInstant } from './time.mjs';

function erf(x) {
  // Abramowitz & Stegun 7.1.26，最大误差 1.5e-7
  const a1 = 0.254829592, a2 = -0.284496736, a3 = 1.421413741;
  const a4 = -1.453152027, a5 = 1.061405429, p = 0.3275911;
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const t = 1 / (1 + p * ax);
  const y = 1 - (((((a5 * t + a4) * t) + a3) * t + a2) * t + a1) * t * Math.exp(-ax * ax);
  return sign * y;
}
export function normCdf(x) { return 0.5 * (1 + erf(x / Math.SQRT2)); }
export function normPdf(x) { return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI); }

function num(v) { return toNumber(fixed(v)); }

export function d1d2({ spot, strike, t, vol, rate }) {
  const S = num(spot), K = num(strike), r = num(rate), sigma = num(vol), T = t;
  if (T <= 0) return null;
  const d1 = (Math.log(S / K) + (r + sigma * sigma / 2) * T) / (sigma * Math.sqrt(T));
  return { d1, d2: d1 - sigma * Math.sqrt(T) };
}

// 单张期权（未乘 multiplier）价格，单位元
export function bsPrice({ type, spot, strike, t, vol, rate }) {
  const S = num(spot), K = num(strike), r = num(rate);
  if (t <= 0) return Math.max(0, type === 'call' ? S - K : K - S);
  const { d1, d2 } = d1d2({ spot, strike, t, vol, rate });
  const disc = Math.exp(-r * t);
  if (type === 'call') return S * normCdf(d1) - K * disc * normCdf(d2);
  return K * disc * normCdf(-d2) - S * normCdf(-d1);
}

// 单张期权希腊字母（未乘 multiplier）。vega 针对绝对波动率变化 0.01。
export function bsGreeks({ type, spot, strike, t, vol, rate }) {
  const S = num(spot), sigma = num(vol);
  if (t <= 0) return { delta: 0, gamma: 0, vega: 0 };
  const { d1 } = d1d2({ spot, strike, t, vol, rate });
  const deltaUnit = type === 'call' ? normCdf(d1) : normCdf(d1) - 1;
  const gammaUnit = normPdf(d1) / (S * sigma * Math.sqrt(t));
  const vegaUnit = (S * normPdf(d1) * Math.sqrt(t)) / 100; // per 0.01 vol
  return { delta: deltaUnit, gamma: gammaUnit, vega: vegaUnit };
}

// 单张期权价格与按 multiplier 折算后的组合量（wire.md 口径）
export function valueContract(contract, { spot, vol, rate, nowMs }) {
  const T = yearFraction(nowMs, expiryInstant(contract.expiry));
  if (T <= 0) return { t: T, price: bsPrice({ type: contract.type, spot, strike: contract.strike, t: 0, vol, rate }), delta: 0, gamma: 0, vega: 0 };
  const price = bsPrice({ type: contract.type, spot, strike: contract.strike, t: T, vol, rate });
  const g = bsGreeks({ type: contract.type, spot, strike: contract.strike, t: T, vol, rate });
  const m = Number(contract.multiplier);
  return {
    t: T,
    price,
    delta: g.delta * m,
    gamma: g.gamma * m,
    vega: g.vega * m,
    premiumYuan: price * m,
  };
}

// 由市场价反推隐含波动率（二分法），无法反推返回 null
export function impliedVol({ type, spot, strike, t, rate, target }) {
  const targetN = num(target);
  const loN = num('0.0001'), hiN = num('5');
  const f = (v) => bsPrice({ type, spot, strike, t, rate, vol: v });
  if (targetN <= f(loN) || targetN >= f(hiN)) return null;
  let lo = fixed(loN), hi = fixed(hiN);
  for (let i = 0; i < 100; i++) {
    const mid = quantize((toNumber(lo) + toNumber(hi)) / 2, 8);
    const p = f(mid);
    if (Math.abs(p - targetN) < toNumber(fixed('0.00005'))) return mid;
    if (p < targetN) lo = mid; else hi = mid;
  }
  return quantize((toNumber(lo) + toNumber(hi)) / 2, 6);
}
