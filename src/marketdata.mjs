// 合成行情与参数的本地存储。所有读取都必须传入评估时间：
// 只返回 published <= now 的最新记录，并按 wire.md 执行 spot TTL 与参数有效期。
import { fixed, add, div } from './decimal.mjs';
import { ms, isVisible, withinTtl } from './time.mjs';
import { Reason } from './reasons.mjs';

export class MarketData {
  constructor(config) {
    this.config = config;
    this.spots = [];          // 按时间排列的 spot 事实
    this.surfaces = new Map(); // version -> 不可变快照
  }

  ingestSpot(event) {
    const p = event.payload;
    const spot = {
      eventId: event.id,
      published: ms(p.published),
      observedAt: ms(event.observedAt),
      bid: fixed(p.bid), ask: fixed(p.ask), depth: BigInt(p.depth),
      mid: div(add(fixed(p.bid), fixed(p.ask)), fixed('2')),
      raw: { bid: p.bid, ask: p.ask, depth: p.depth, published: p.published },
    };
    this.spots.push(spot);
    this.spots.sort((a, b) => a.published - b.published);
    return spot;
  }

  ingestSurface(event) {
    const p = event.payload;
    const snapshot = {
      version: p.version,
      eventId: event.id,
      published: ms(p.published),
      observedAt: ms(event.observedAt),
      ratesBps: p.ratesBps,
      rate: fixed(String(Number(p.ratesBps) / 10000)),
      nodes: p.nodes.map((n) => ({ strike: n.strike, vol: n.vol })),
      raw: { ...p },
    };
    this.surfaces.set(p.version, snapshot);
    return snapshot;
  }

  // 研究员直接提交曲面（模拟事件，仍带发布时间）
  submitSurface({ version, nodes, ratesBps, published, observedAt }) {
    return this.ingestSurface({
      id: `surface-submit-${version}`,
      observedAt,
      payload: { version, nodes, ratesBps, published },
    });
  }

  latestVisibleSpot(nowMs) {
    let chosen = null;
    for (const s of this.spots) {
      if (isVisible(s.published, nowMs)) chosen = s;
    }
    if (!chosen) return { ok: false, reason: Reason.NO_SPOT };
    if (!withinTtl(chosen.published, nowMs, this.config.spotTtlMs)) {
      return { ok: false, reason: Reason.SPOT_STALE, spot: chosen };
    }
    return { ok: true, spot: chosen };
  }

  visibleSurface(version, nowMs) {
    const snap = this.surfaces.get(version);
    if (!snap) return { ok: false, reason: Reason.PARAM_VERSION_UNKNOWN };
    if (!isVisible(snap.published, nowMs)) return { ok: false, reason: Reason.PARAM_NOT_VISIBLE, snapshot: snap };
    if (!withinTtl(snap.published, nowMs, this.config.paramTtlMs)) {
      return { ok: false, reason: Reason.PARAM_EXPIRED, snapshot: snap };
    }
    return { ok: true, snapshot: snap };
  }

  latestVisibleVersion(nowMs) {
    let chosen = null;
    for (const snap of this.surfaces.values()) {
      if (isVisible(snap.published, nowMs) && (!chosen || snap.version > chosen.version)) chosen = snap;
    }
    if (!chosen) return { ok: false, reason: Reason.NO_VOL };
    if (!withinTtl(chosen.published, nowMs, this.config.paramTtlMs)) {
      return { ok: false, reason: Reason.PARAM_EXPIRED, snapshot: chosen };
    }
    return { ok: true, snapshot: chosen };
  }
}
