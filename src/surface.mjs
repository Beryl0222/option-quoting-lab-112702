// 波动率曲面治理：可见性、噪声剔除、缺失插值、平坦外推，
// 再把 BS 理论价投影到 wire.md 的公开无套利界限（同到期、同类型 call）：
// 非负、上限标的价、随 strike 不增且凸、斜率不小于负贴现因子。
// 修复后的曲面才允许进入客户报价；不可修复则逐合约保留 SURFACE_ARBITRAGE 原因。
import { fixed, toNumber } from './decimal.mjs';
import { bsPrice } from './pricer.mjs';
import { Reason } from './reasons.mjs';

function num(v) { return toNumber(fixed(v)); }

// 节点治理：非法/噪声节点剔除，返回有效节点与逐节点审计
export function cleanNodes(rawNodes, config) {
  const minVol = num(config.minVol), maxVol = num(config.maxVol), noise = num(config.noiseAbsVol);
  const parsed = [];
  const audit = [];
  for (const node of rawNodes) {
    let vol;
    try { vol = fixed(node.vol); } catch { audit.push({ strike: node.strike, status: 'invalid', reason: Reason.VOL_NODE_NOISY }); continue; }
    const v = num(vol);
    if (!(v > minVol) || !(v <= maxVol)) {
      audit.push({ strike: node.strike, status: 'invalid', vol: node.vol, reason: Reason.VOL_NODE_NOISY });
      continue;
    }
    parsed.push({ strike: num(node.strike), vol: v, raw: node });
  }
  parsed.sort((a, b) => a.strike - b.strike);

  // 噪声：相对相邻有效节点线性插值偏离 > noiseAbsVol；两端按最近邻比较
  const clean = [];
  for (let i = 0; i < parsed.length; i++) {
    const cur = parsed[i];
    let baseline = null;
    if (parsed.length >= 2) {
      if (i > 0 && i < parsed.length - 1) {
        const [a, b] = [parsed[i - 1], parsed[i + 1]];
        baseline = a.vol + (b.vol - a.vol) * ((cur.strike - a.strike) / (b.strike - a.strike));
      } else if (i === 0) baseline = parsed[1].vol;
      else baseline = parsed[i - 1].vol;
    }
    if (baseline !== null && Math.abs(cur.vol - baseline) > noise) {
      audit.push({ strike: cur.raw.strike, status: 'noisy', vol: cur.raw.vol, baseline: baseline.toFixed(6), reason: Reason.VOL_NODE_NOISY });
    } else {
      clean.push(cur);
      audit.push({ strike: cur.raw.strike, status: 'kept', vol: cur.raw.vol });
    }
  }
  return { clean, audit };
}

// 线性插值 + 端点平坦外推
export function interpVol(clean, strike) {
  const k = num(strike);
  if (clean.length === 0) return null;
  if (k <= clean[0].strike) return { vol: clean[0].vol, flag: k < clean[0].strike ? Reason.VOL_EXTRAPOLATED : null };
  if (k >= clean[clean.length - 1].strike) {
    const last = clean[clean.length - 1];
    return { vol: last.vol, flag: k > last.strike ? Reason.VOL_EXTRAPOLATED : null };
  }
  for (let i = 0; i < clean.length - 1; i++) {
    const a = clean[i], b = clean[i + 1];
    if (k >= a.strike && k <= b.strike) {
      const onNode = k === a.strike || k === b.strike;
      if (onNode) return { vol: (k === a.strike ? a.vol : b.vol), flag: null };
      const v = a.vol + (b.vol - a.vol) * ((k - a.strike) / (b.strike - a.strike));
      return { vol: v, flag: Reason.VOL_NODE_MISSING };
    }
  }
  return null;
}

// 循环投影：非负、上限 S、不增、凸（相邻斜率递减），并满足 wire.md 的
// 斜率下界 s_i/ΔK >= -df（即 p_{i+1} - p_i <= df·ΔK，约束价格倒挂幅度）。
// 用斜率 s_i = p_i - p_{i+1} 表达：不增要求 s_i >= 0；凸要求 s_i >= s_{i+1}。
// 价格由末端价 p_{n-1} 与斜率重建，避免累积漂移。
function projectCallBounds(prices, strikes, spotN, discN, tol, maxIter) {
  let p = prices.slice();
  const n = p.length;
  // 每个间隔允许的最大倒挂（正值）：df × 行权间距
  const maxInverse = strikes.slice(1).map((K, i) => discN * (K - strikes[i]));
  let converged = false;
  let iter = 0;
  for (; iter < maxIter; iter++) {
    const start = p.slice();
    // 1. 界限：0 <= p_i <= S
    for (let i = 0; i < n; i++) p[i] = Math.min(spotN, Math.max(0, p[i]));

    // 2. 转斜率：不增要求 s_i >= 0；同时记录 wire.md 倒挂下界用于收敛审计
    const s = [];
    for (let i = 0; i < n - 1; i++) s.push(Math.max(0, p[i] - p[i + 1]));

    // 3. 凸性：s_0 >= s_1 >= ... ，PAVA 违例块（s_i < s_{i+1}）合并；合并后反向回扫
    const blocks = s.map((v) => ({ v, w: 1 }));
    let i = 0;
    while (i < blocks.length - 1) {
      if (blocks[i].v < blocks[i + 1].v) {
        const w = blocks[i].w + blocks[i + 1].w;
        const v = (blocks[i].v * blocks[i].w + blocks[i + 1].v * blocks[i + 1].w) / w;
        blocks.splice(i, 2, { v, w });
        i = Math.max(0, i - 1);
      } else i += 1;
    }
    const slopes = [];
    for (const b of blocks) for (let k = 0; k < b.w; k++) slopes.push(b.v);

    // 4. 由末端价重建（末端在 [0,S] 内）
    p[n - 1] = Math.min(spotN, Math.max(0, p[n - 1]));
    for (let j = n - 2; j >= 0; j--) p[j] = p[j + 1] + slopes[j];

    let maxMove = 0;
    for (let k = 0; k < n; k++) maxMove = Math.max(maxMove, Math.abs(p[k] - start[k]));
    if (maxMove < tol) { converged = true; iter += 1; break; }
  }
  return { prices: p, converged, iterations: iter };
}

function checkCallBounds(prices, strikes, spotN, discN, tol) {
  const violations = [];
  const n = prices.length;
  for (let i = 0; i < n; i++) {
    if (prices[i] < -tol || prices[i] > spotN + tol) violations.push({ index: i, rule: 'bounds' });
  }
  for (let i = 0; i < n - 1; i++) {
    const s = prices[i] - prices[i + 1];
    if (s < -tol) violations.push({ index: i, rule: 'monotonic' });
    const floor = -discN * (strikes[i + 1] - strikes[i]);
    if (s < floor - tol) violations.push({ index: i, rule: 'slopeFloor' });
  }
  // 凸：相邻斜率递减 s_i >= s_{i+1}
  const slopes = [];
  for (let i = 0; i < n - 1; i++) slopes.push(prices[i] - prices[i + 1]);
  for (let i = 0; i < slopes.length - 1; i++) {
    if (slopes[i] + tol < slopes[i + 1]) violations.push({ index: i, rule: 'convex' });
  }
  return violations;
}

// 主入口：对一组同到期期权做曲面估值与无套利修复
export function evaluateSurface({ surface, contracts, spot, rate, nowMs, tByExpiry, config }) {
  const result = new Map();
  const { clean, audit: nodeAudit } = cleanNodes(surface.nodes ?? [], config);
  if (clean.length === 0) {
    for (const c of contracts) {
      result.set(c.id, { ok: false, reasons: [Reason.NO_VOL], nodeAudit });
    }
    return { result, nodeAudit, groups: [] };
  }
  const spotN = num(spot);
  const groups = [];

  // 按到期+类型分组；put 通过 put-call parity 由修复后的同履约 call 导出
  const expiries = [...new Set(contracts.map((c) => c.expiry))].sort();
  for (const expiry of expiries) {
    const group = contracts.filter((c) => c.expiry === expiry);
    const calls = group.filter((c) => c.type === 'call').sort((a, b) => num(a.strike) - num(b.strike));
    if (calls.length === 0) continue;
    const T = tByExpiry.get(expiry);
    const disc = Math.exp(-num(rate) * T);
    const strikes = calls.map((c) => num(c.strike));

    const raw = calls.map((c) => {
      const iv = interpVol(clean, c.strike);
      const vol = iv.vol;
      const price = T > 0 ? bsPrice({ type: 'call', spot, strike: c.strike, t: T, vol, rate })
        : Math.max(0, spotN - num(c.strike));
      return { contract: c, vol, volFlag: iv.flag, rawPrice: price };
    });

    const { prices, converged, iterations } = projectCallBounds(
      raw.map((r) => r.rawPrice), strikes, spotN, disc, num(config.repairTol), config.repairMaxIter);
    const residual = checkCallBounds(prices, strikes, spotN, disc, num(config.repairTol));
    const warn = num(config.maxAdjustWarn);
    groups.push({
      expiry, strikes, iterations, converged,
      rawPrices: raw.map((r) => r.rawPrice),
      adjustedPrices: prices.slice(),
      residual,
    });

    const callById = new Map();
    raw.forEach((r, i) => {
      const adjusted = prices[i];
      const delta = Math.abs(adjusted - r.rawPrice);
      const reasons = [];
      if (r.volFlag) reasons.push(r.volFlag);
      if (delta > 1e-9) reasons.push(Reason.SURFACE_ADJUSTED);
      const ok = converged && !residual.some((v) => v.index === i);
      if (!ok) reasons.push(Reason.SURFACE_ARBITRAGE);
      callById.set(r.contract.id, {
        ok, reasons,
        rawVol: r.vol, usedVol: r.vol,
        rawPrice: r.rawPrice, adjustedPrice: adjusted,
        maxAdjust: delta,
        materialAdjust: delta > warn,
        t: T,
      });
    });

    for (const c of group) {
      if (c.type === 'call') {
        result.set(c.id, callById.get(c.id));
      } else {
        const call = callById.get(c.id) ?? callById.get(calls.find((x) => x.strike === c.strike)?.id);
        if (!call) { result.set(c.id, { ok: false, reasons: [Reason.SURFACE_ARBITRAGE], nodeAudit }); continue; }
        const K = num(c.strike);
        const putPrice = call.adjustedPrice + K * disc - spotN;
        const boundOk = putPrice >= -num(config.repairTol) && putPrice <= K * disc + num(config.repairTol);
        result.set(c.id, {
          ok: call.ok && boundOk,
          reasons: boundOk ? call.reasons : [...call.reasons, Reason.SURFACE_ARBITRAGE],
          rawVol: call.rawVol, usedVol: call.usedVol,
          rawPrice: call.rawPrice + K * disc - spotN,
          adjustedPrice: Math.max(0, putPrice),
          maxAdjust: call.maxAdjust,
          materialAdjust: call.materialAdjust,
          t: T,
        });
      }
    }
  }
  return { result, nodeAudit, groups };
}
