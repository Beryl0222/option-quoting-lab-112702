import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanNodes, interpVol, evaluateSurface } from '../src/surface.mjs';
import { makeConfig } from '../src/config.mjs';
import { fixed } from '../src/decimal.mjs';
import { Reason } from '../src/reasons.mjs';

const cfg = makeConfig();
const contracts = [90, 100, 110].map((K) => ({
  id: `C${K}`, strike: String(K), type: 'call', expiry: '2026-12-18', multiplier: '100',
}));
const tMap = new Map([['2026-12-18', 21 / 365]]);

test('噪声节点被剔除并保留审计原因', () => {
  const { clean, audit } = cleanNodes([
    { strike: '90', vol: '0.4' }, { strike: '100', vol: '0.2' }, { strike: '110', vol: '0.5' },
  ], cfg);
  assert.deepEqual(clean.map((n) => n.strike), [90, 100]);
  assert.ok(audit.find((a) => a.status === 'noisy' && a.reason === Reason.VOL_NODE_NOISY));
});

test('非法波动率（零/负/超界）剔除', () => {
  const { clean } = cleanNodes([
    { strike: '90', vol: '0' }, { strike: '100', vol: '0.2' }, { strike: '110', vol: '9' },
  ], cfg);
  assert.equal(clean.length, 1);
});

test('缺失节点线性插值，越界平坦外推', () => {
  const clean = [{ strike: 90, vol: 0.2 }, { strike: 110, vol: 0.4 }].map((x) => ({ ...x, raw: x }));
  const mid = interpVol(clean, 100);
  assert.ok(Math.abs(mid.vol - 0.3) < 1e-12);
  assert.equal(mid.flag, Reason.VOL_NODE_MISSING);
  const out = interpVol(clean, 120);
  assert.equal(out.vol, 0.4);
  assert.equal(out.flag, Reason.VOL_EXTRAPOLATED);
});

test('全部节点无效时逐合约返回 NO_VOL', () => {
  const r = evaluateSurface({
    surface: { nodes: [{ strike: '90', vol: '0' }] },
    contracts, spot: fixed('100'), rate: fixed('0.02'), nowMs: 0, tByExpiry: tMap, config: cfg,
  });
  for (const v of r.result.values()) {
    assert.equal(v.ok, false);
    assert.ok(v.reasons.includes(Reason.NO_VOL));
  }
});

test('套利曲面被投影到单调不增且凸，并对重大调整阻断客户报价', () => {
  // 中段高波动率 0.6 偏离邻位 0.35 恰好在噪声阈值内（不剔除），
  // 但对应 call 价格违反凸性，必须由无套利投影修复。
  const r = evaluateSurface({
    surface: { nodes: [{ strike: '90', vol: '0.35' }, { strike: '100', vol: '0.6' }, { strike: '110', vol: '0.35' }] },
    contracts, spot: fixed('100'), rate: fixed('0.02'), nowMs: 0, tByExpiry: tMap, config: cfg,
  });
  assert.deepEqual(r.nodeAudit.map((a) => a.status), ['kept', 'kept', 'kept']);
  const g = r.groups[0];
  assert.equal(g.converged, true);
  assert.ok(g.residual.length === 0);
  const p = g.adjustedPrices;
  // 非负、不增、上限标的价
  for (let i = 0; i < p.length; i++) assert.ok(p[i] >= 0 && p[i] <= 100);
  for (let i = 1; i < p.length; i++) assert.ok(p[i] <= p[i - 1] + 1e-9);
  // 凸：相邻斜率递减 s_i >= s_{i+1}
  const slopes = p.slice(0, -1).map((v, i) => v - p[i + 1]);
  for (let i = 1; i < slopes.length; i++) assert.ok(slopes[i - 1] + 1e-9 >= slopes[i]);
  // 中段调整巨大，必须阻断
  const c100 = r.result.get('C100');
  assert.equal(c100.materialAdjust, true);
  assert.ok(c100.reasons.includes(Reason.SURFACE_ADJUSTED));
});

test('合理平滑曲面无需调整即可报价', () => {
  const wide = [80, 100, 120].map((K) => ({
    id: `C${K}`, strike: String(K), type: 'call', expiry: '2026-12-18', multiplier: '100',
  }));
  const r = evaluateSurface({
    surface: { nodes: [{ strike: '80', vol: '0.2' }, { strike: '100', vol: '0.2' }, { strike: '120', vol: '0.2' }] },
    contracts: wide, spot: fixed('100'), rate: fixed('0.02'), nowMs: 0, tByExpiry: tMap, config: cfg,
  });
  assert.equal(r.groups[0].converged, true);
  for (const [id, v] of r.result) {
    assert.equal(v.ok, true, id);
    assert.equal(v.materialAdjust, false, `${id} adjust=${v.maxAdjust}`);
  }
});

test('斜率下界：修复后相邻价差不小于负贴现因子', () => {
  const r = evaluateSurface({
    surface: { nodes: [{ strike: '90', vol: '0.25' }, { strike: '100', vol: '0.24' }, { strike: '110', vol: '0.245' }] },
    contracts, spot: fixed('100'), rate: fixed('0.5'), nowMs: 0, tByExpiry: tMap, config: cfg,
  });
  const disc = Math.exp(-0.5 * (21 / 365));
  const p = r.groups[0].adjustedPrices;
  const K = r.groups[0].strikes;
  for (let i = 0; i < p.length - 1; i++) {
    // s_i/ΔK >= -df
    assert.ok((p[i] - p[i + 1]) / (K[i + 1] - K[i]) >= -disc - 1e-4);
  }
});
