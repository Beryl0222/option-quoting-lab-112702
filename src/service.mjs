// 做市服务核心：报价周期编排、无套利估值、风险缩量/撤回、成交处置、对冲编排与查询。
// 所有决策都在显式评估时间 nowMs 下做出；估值与真实成交分别记录，互不改写。
import { fixed, toString, quantize } from './decimal.mjs';
import { ms, expiryInstant, yearFraction } from './time.mjs';
import { makeConfig } from './config.mjs';
import { Reason } from './reasons.mjs';
import { MarketData } from './marketdata.mjs';
import { Account } from './account.mjs';
import { SimExchange } from './exchange.mjs';
import { evaluateSurface } from './surface.mjs';
import { valueContract } from './pricer.mjs';
import { buildQuote, splitSides } from './quoter.mjs';
import {
  exposureIntervals, underlyingExposure, hardLimits, checkLimits, sizeNewQuote,
} from './risk.mjs';
import { HedgeManager } from './hedge.mjs';

export class QuotingService {
  constructor(entities, config = {}) {
    this.entities = entities;
    this.config = makeConfig(config);
    this.market = new MarketData(this.config);
    this.account = new Account(entities, this.config);
    this.exchange = new SimExchange();
    this.hedge = new HedgeManager(this.config, entities);
    this.limits = hardLimits(entities, this.config);
    this.enabled = new Set(entities.options.map((o) => o.id));
    this.pinnedVersion = null;
    this.cycles = [];
    this.quoteBook = [];        // 双侧父报价（估值输出，非成交）
    this.decisions = [];        // 每次 keep/shrink/cancel/halt 决策
    this.valuationCache = new Map(); // cycleId -> 估值快照
    this.lastCycle = null;
    this.eventLog = [];
  }

  // ---- 做市员操作 ----
  enableContract(id) { if (this.account.options.has(id)) this.enabled.add(id); return this.enabled.has(id); }
  disableContract(id) { this.enabled.delete(id); return !this.enabled.has(id); }
  switchVersion(version) {
    if (!this.market.surfaces.has(version)) return { ok: false, reason: Reason.PARAM_VERSION_UNKNOWN };
    this.pinnedVersion = version;
    return { ok: true, version };
  }
  setLatestPolicy() { this.pinnedVersion = null; return { ok: true, policy: 'latest' }; }

  // ---- 事实摄入 ----
  ingest(event) {
    this.eventLog.push(event.id);
    switch (event.type) {
      case 'spot': return this.market.ingestSpot(event);
      case 'vol_surface': return this.market.ingestSurface(event);
      default: return null;
    }
  }

  _resolveSurface(nowMs) {
    if (this.pinnedVersion !== null) return this.market.visibleSurface(this.pinnedVersion, nowMs);
    return this.market.latestVisibleVersion(nowMs);
  }

  _buildValuations(nowMs, surfaceSnapshot, spotRecord) {
    const tByExpiry = new Map();
    for (const o of this.entities.options) {
      if (!tByExpiry.has(o.expiry)) tByExpiry.set(o.expiry, yearFraction(nowMs, expiryInstant(o.expiry)));
    }
    const { result, nodeAudit, groups } = evaluateSurface({
      surface: surfaceSnapshot,
      contracts: this.entities.options,
      spot: spotRecord.mid, // 定价与无套利界限统一使用盘口中间价
      rate: surfaceSnapshot.rate,
      nowMs,
      tByExpiry,
      config: this.config,
    });
    // 用修复后的价格反推 IV，再统一计算组合希腊字母
    const valuations = new Map();
    for (const o of this.entities.options) {
      const r = result.get(o.id);
      const T = tByExpiry.get(o.expiry);
      const v = valueContract(o, {
        spot: spotRecord.mid, vol: fixed(r.usedVol), rate: surfaceSnapshot.rate, nowMs,
      });
      valuations.set(o.id, {
        ...r,
        t: T,
        delta: v.delta,
        gamma: v.gamma,
        vega: v.vega,
        multiplier: Number(o.multiplier),
        strike: o.strike,
        type: o.type,
        expiry: o.expiry,
      });
    }
    return { valuations, nodeAudit, groups };
  }

  // 到期处理：失效合约不再计未来敏感度，已产生结算现金保留在账户
  _settleExpiries(nowMs) {
    const out = [];
    for (const o of this.entities.options) {
      const pos = this.account.positions.get(o.id);
      if (!pos || pos.qty === 0n || pos.settled) continue;
      if (nowMs >= expiryInstant(o.expiry)) {
        const spotPick = [...this.market.spots].reverse().find((s) => s.published <= nowMs);
        if (!spotPick) {
          this.decisions.push({ at: nowMs, contract: o.id, action: 'settle_pending', reason: Reason.SETTLEMENT_NO_SPOT });
          continue;
        }
        const rec = this.account.settle(o.id, toString(spotPick.ask, 2), { id: `settle-${o.id}`, at: nowMs });
        out.push(rec);
      }
    }
    return out;
  }

  // ---- 报价周期 ----
  runCycle(cycleEvent) {
    const nowMs = ms(cycleEvent.observedAt);
    const cycleId = cycleEvent.payload.id;
    const expired = this.exchange.expireQuotes(nowMs, this.config.quoteTtlMs);
    for (const q of expired) this.decisions.push({ at: nowMs, quoteId: q.id, contract: q.contract, action: 'expire', reason: Reason.QUOTE_TTL_EXPIRED });
    const settlements = this._settleExpiries(nowMs);

    const cycle = {
      cycleId, at: nowMs, observedAt: cycleEvent.observedAt, eventId: cycleEvent.id,
      quotes: [], blocked: [], decisions: [], settlements, exposures: null, hedge: null,
    };

    const spotRes = this.market.latestVisibleSpot(nowMs);
    const surfaceRes = this._resolveSurface(nowMs);

    // 无可用标的价：停止所有在挂报价，不新增承诺
    if (!spotRes.ok) {
      const stopped = this._stopAll(nowMs, spotRes.reason);
      cycle.blocked.push(...stopped, { action: 'no_quote', reason: spotRes.reason, at: nowMs });
      this.cycles.push(cycle); this.lastCycle = cycle;
      return cycle;
    }
    if (!surfaceRes.ok) {
      const stopped = this._stopAll(nowMs, surfaceRes.reason);
      cycle.blocked.push(...stopped, { action: 'no_quote', reason: surfaceRes.reason, at: nowMs });
      this.cycles.push(cycle); this.lastCycle = cycle;
      return cycle;
    }

    const spotRecord = spotRes.spot;
    const spotYuan = toString(spotRecord.mid, this.config.priceDecimals);
    const surfaceSnapshot = surfaceRes.snapshot;
    const { valuations, nodeAudit, groups } = this._buildValuations(nowMs, surfaceSnapshot, spotRecord);
    this.valuationCache.set(cycleId, {
      at: nowMs,
      spot: spotRecord.raw,
      surface: surfaceSnapshot.raw,
      valuations: [...valuations.entries()].map(([id, v]) => ({
        contract: id,
        usedVol: toString(quantize(v.usedVol, 6), 6),
        rawPrice: toString(quantize(v.rawPrice, 6), 6),
        adjustedPrice: toString(quantize(v.adjustedPrice, 6), 6),
        delta: Number(v.delta.toFixed(6)),
        gamma: Number(v.gamma.toFixed(6)),
        vega: Number(v.vega.toFixed(6)),
        reasons: v.reasons,
      })),
      nodeAudit,
      surfaceGroups: groups.map((g) => ({
        expiry: g.expiry,
        converged: g.converged,
        iterations: g.iterations,
        residual: g.residual,
        rawPrices: g.rawPrices.map((x) => Number(x.toFixed(6))),
        adjustedPrices: g.adjustedPrices.map((x) => Number(x.toFixed(6))),
      })),
    });

    // 先处理停用/到期/曲面不可报价合约：撤回其在挂报价
    for (const o of this.entities.options) {
      const v = valuations.get(o.id);
      const expiredContract = nowMs >= expiryInstant(o.expiry);
      const reasons = [];
      if (expiredContract) reasons.push(Reason.CONTRACT_EXPIRED);
      if (!this.enabled.has(o.id)) reasons.push(Reason.CONTRACT_DISABLED);
      if (v && (!v.ok || v.materialAdjust)) {
        // 套利矛盾无法修复，或修复偏离超过公开警示口径：禁止客户报价
        reasons.push(...v.reasons.filter((r) => r === Reason.SURFACE_ARBITRAGE));
        if (v.materialAdjust) reasons.push(Reason.SURFACE_ARBITRAGE);
      }
      if (reasons.length) {
        const stopped = this._stopContract(o.id, nowMs, reasons[0]);
        cycle.blocked.push(...stopped.map((s) => ({ ...s, reasons })));
        cycle.blocked.push({ contract: o.id, action: 'no_quote', reasons: [...new Set(reasons)], at: nowMs });
      }
    }

    const live = this.exchange.liveQuotes(nowMs, this.config.quoteTtlMs);
    let exposure = exposureIntervals({
      account: this.account, liveQuotes: live, valuations,
    });
    let uInfo = underlyingExposure({ account: this.account, liveQuotes: live, valuations });
    let breaches = checkLimits(exposure, this.limits, uInfo);

    // 存量已越线：先缩量/撤回，未恢复前 halt，不新增承诺
    let halt = false;
    if (breaches.length) {
      const repaired = this._shrinkToLimits(nowMs, valuations, cycle);
      const live2 = this.exchange.liveQuotes(nowMs, this.config.quoteTtlMs);
      exposure = exposureIntervals({ account: this.account, liveQuotes: live2, valuations });
      uInfo = underlyingExposure({ account: this.account, liveQuotes: live2, valuations });
      breaches = checkLimits(exposure, this.limits, uInfo);
      if (breaches.length) {
        halt = true;
        this.decisions.push({ at: nowMs, action: 'halt', breaches, reason: Reason.RISK_HALT });
        cycle.decisions.push({ action: 'halt', breaches });
      }
    }

    // 生成/改单报价。acceptedThisCycle 跨合约累积本周期已通过风险检查的新报价，
    // 使后续合约必须在包含既有承诺的组合下通过限额（现金/希腊字母压力不重复计算）。
    const acceptedThisCycle = [];
    for (const o of this.entities.options) {
      const v = valuations.get(o.id);
      const expiredContract = nowMs >= expiryInstant(o.expiry);
      if (expiredContract || !this.enabled.has(o.id) || !v.ok || v.materialAdjust) continue;

      const built = buildQuote({
        contract: o, valuation: v, spotYuan, spotRecord, config: this.config,
        surfaceVersion: surfaceSnapshot.version, cycleId, nowMs,
        exchange: this.exchange, surfaceSnapshot, maxQty: this.config.maxQuoteQty,
      });
      if (!built.ok) {
        const stopped = this._stopContract(o.id, nowMs, built.reasons[built.reasons.length - 1]);
        cycle.blocked.push(...stopped.map((s) => ({ ...s, reasons: built.reasons })));
        cycle.blocked.push({ contract: o.id, action: 'no_quote', reasons: built.reasons, at: nowMs });
        continue;
      }

      if (halt) {
        cycle.blocked.push({ contract: o.id, action: 'no_quote', reasons: [Reason.RISK_HALT], at: nowMs });
        continue;
      }

      const oldSides = live.filter((q) => q.contract === o.id);
      const placed = [];
      // 改单并存期：旧报价在撤单终端回报到达前仍在挂，必须与新单同时计风险；
      // 基准 = 当前全部在挂（含本合约旧单）+ 本周期已接受的其他合约新单。
      const baseline = this.exchange.liveQuotes(nowMs, this.config.quoteTtlMs)
        .concat(acceptedThisCycle.filter((p) => p.contract !== o.id));
      for (const sideQuote of splitSides(built.quote)) {
        const sized = sizeNewQuote({
          candidate: sideQuote,
          existingQuotes: baseline,
          account: this.account,
          valuations,
          limits: this.limits,
          maxQty: this.config.maxQuoteQty,
          underlyingInfo: uInfo,
        });
        if (sized.qty === 0) {
          cycle.blocked.push({
            contract: o.id, side: sideQuote.side, action: 'no_quote',
            reasons: sized.halt ? [Reason.RISK_HALT] : [Reason.RISK_LIMIT],
            tried: sized.tried, at: nowMs,
          });
          if (sized.halt) break;
          continue;
        }
        sideQuote.qty = sized.qty;
        placed.push(sideQuote);
        baseline.push(sideQuote); // 另一侧报价要把已通过的本侧也算进去
      }
      if (placed.length === 0) {
        this._stopContract(o.id, nowMs, Reason.RISK_LIMIT);
        continue;
      }
      // 改单：旧报价发撤单请求，在终端回报到达前继续在挂；新报价同时入簿（短暂并存计入风险）
      const oldIds = oldSides.map((q) => q.id);
      const stored = this.exchange.requestReplace(oldIds, placed, nowMs);
      for (const p of placed) acceptedThisCycle.push(p);
      this.quoteBook.push({ ...built.quote, qty: Math.max(...placed.map((p) => p.qty)), sides: stored.map((s) => s.id), replaced: oldIds });
      cycle.quotes.push({
        contract: o.id,
        bid: built.quote.bid, ask: built.quote.ask, theo: built.quote.theo,
        qty: Math.max(...placed.map((p) => p.qty)),
        sides: stored.map((s) => ({ id: s.id, side: s.side, qty: s.qty, price: s.price })),
        replaced: oldIds,
        reasons: built.reasons,
        basis: built.quote.basis,
      });
    }

    const finalLive = this.exchange.liveQuotes(nowMs, this.config.quoteTtlMs);
    cycle.exposures = {
      worstCase: exposureIntervals({ account: this.account, liveQuotes: finalLive, valuations }),
      underlying: underlyingExposure({ account: this.account, liveQuotes: finalLive, valuations }),
      limits: {
        delta: this.limits.delta, gamma: this.limits.gamma, vega: this.limits.vega,
        cashCents: this.limits.cashCents.toString(),
        inventory: [this.limits.inventoryLow.toString(), this.limits.inventoryHigh.toString()],
      },
      breaches: checkLimits(
        exposureIntervals({ account: this.account, liveQuotes: finalLive, valuations }),
        this.limits,
        underlyingExposure({ account: this.account, liveQuotes: finalLive, valuations })),
    };

    // 对冲：仅针对真实期权头寸 delta；初始标的库存不触发交易，在途不计入已对冲
    const optionDelta = this._realOptionDelta(valuations);
    const hasOptionPosition = [...this.account.positions.values()].some((p) => p.qty !== 0n);
    const hedgeGap = this.hedge.gap({ account: this.account, optionDelta, spot: spotRecord });
    const plan = hasOptionPosition
      ? this.hedge.planOrder({ account: this.account, optionDelta, spot: spotRecord })
      : { ok: true, order: null, reasons: [], gapShares: hedgeGap.gapShares };
    let hedgeResult = null;
    if (plan.ok && plan.order) {
      hedgeResult = this.exchange.executeHedge(plan.order, spotRecord);
      // 本地模拟立即成交（可能部分）；成交部分才改变真实账户
      const filled = BigInt(hedgeResult.filledQty);
      if (filled > 0n) {
        const fillEvent = {
          id: `${hedgeResult.id}-fill`,
          observedAt: cycleEvent.observedAt,
          payload: {
            underlying: hedgeResult.underlying, side: hedgeResult.side,
            qty: filled.toString(), price: hedgeResult.limitPrice,
          },
        };
        const matched = this.hedge.applyHedgeFillEvent(fillEvent);
        const rec = this.account.applyHedgeFill(fillEvent, { orderId: hedgeResult.id, simulated: true, depth: spotRecord.raw.depth });
        cycle.hedge = { plan: plan.order, exchange: hedgeResult, fill: rec, gap: hedgeGap, reasons: plan.reasons };
      } else {
        cycle.hedge = { plan: plan.order, exchange: hedgeResult, fill: null, gap: hedgeGap, reasons: [Reason.HEDGE_NO_DEPTH] };
      }
    } else {
      cycle.hedge = { plan: null, exchange: null, fill: null, gap: hedgeGap, reasons: plan.reasons };
    }

    this.cycles.push(cycle);
    this.lastCycle = cycle;
    return cycle;
  }

  _realOptionDelta(valuations) {
    let d = 0;
    for (const [id, pos] of this.account.positions) {
      if (pos.qty === 0n) continue;
      d += valuations.get(id).delta * Number(pos.qty);
    }
    return d;
  }

  _stopAll(nowMs, reason) {
    const out = [];
    for (const q of this.exchange.liveQuotes(nowMs, this.config.quoteTtlMs)) {
      this.exchange.requestCancel(q.id, nowMs);
      const d = { at: nowMs, quoteId: q.id, contract: q.contract, side: q.side, action: 'cancel_request', reason };
      this.decisions.push(d); out.push(d);
    }
    return out;
  }

  _stopContract(contractId, nowMs, reason) {
    const out = [];
    for (const q of this.exchange.liveQuotes(nowMs, this.config.quoteTtlMs).filter((x) => x.contract === contractId)) {
      this.exchange.requestCancel(q.id, nowMs);
      const d = { at: nowMs, quoteId: q.id, contract: contractId, side: q.side, action: 'cancel_request', reason };
      this.decisions.push(d); out.push(d);
    }
    return out;
  }

  // 越线后按 vega 贡献逐档缩量，直至满足硬线或全部撤回
  _shrinkToLimits(nowMs, valuations, cycle) {
    const before = this.exchange.liveQuotes(nowMs, this.config.quoteTtlMs).length;
    let guard = 0;
    while (guard++ < 100) {
      const live = this.exchange.liveQuotes(nowMs, this.config.quoteTtlMs);
      const exp = exposureIntervals({ account: this.account, liveQuotes: live, valuations });
      const u = underlyingExposure({ account: this.account, liveQuotes: live, valuations });
      if (checkLimits(exp, this.limits, u).length === 0) break;
      if (live.length === 0) break;
      // 优先压缩 |vega| 贡献最大的在挂侧
      const target = [...live].sort((a, b) =>
        Math.abs(valuations.get(b.contract).vega) * Number(b.qty) -
        Math.abs(valuations.get(a.contract).vega) * Number(a.qty))[0];
      if (BigInt(target.qty) > 1n) {
        target.qty = (BigInt(target.qty) - 1n).toString();
        this.decisions.push({ at: nowMs, quoteId: target.id, contract: target.contract, action: 'shrink', qty: target.qty, reason: Reason.RISK_LIMIT });
        cycle.decisions.push({ quoteId: target.id, action: 'shrink', qty: target.qty });
      } else {
        this.exchange.requestCancel(target.id, nowMs);
        target.status = 'cancel_requested';
        this.decisions.push({ at: nowMs, quoteId: target.id, contract: target.contract, action: 'cancel_request', reason: Reason.RISK_LIMIT });
        cycle.decisions.push({ quoteId: target.id, action: 'cancel_request' });
      }
    }
    return before - this.exchange.liveQuotes(nowMs, this.config.quoteTtlMs).length;
  }

  // ---- 成交事实处理 ----
  handleOptionFill(event) {
    const nowMs = ms(event.observedAt);
    const match = this.exchange.applyOptionFill(event);
    if (!match.ok) {
      this.decisions.push({ at: nowMs, eventId: event.id, action: 'fill_rejected', reason: match.reason });
      return { ok: false, reason: match.reason };
    }
    const quote = match.quote;
    // 成交依据来自报价生成时冻结的快照，参数版本更新不改写
    const basis = { ...quote.basis, quoteId: quote.id, fillEventId: event.id };
    const fillRec = this.account.applyOptionFill(event, basis);

    // 成交后重估：决定哪些报价保留、缩量或撤回（用当时最新可见数据）
    let review = null;
    const spotRes = this.market.latestVisibleSpot(nowMs);
    const surfaceRes = this._resolveSurface(nowMs);
    if (spotRes.ok && surfaceRes.ok) {
      const { valuations } = this._buildValuations(nowMs, surfaceRes.snapshot, spotRes.spot);
      const live = this.exchange.liveQuotes(nowMs, this.config.quoteTtlMs);
      const exp = exposureIntervals({ account: this.account, liveQuotes: live, valuations });
      const u = underlyingExposure({ account: this.account, liveQuotes: live, valuations });
      const breaches = checkLimits(exp, this.limits, u);
      if (breaches.length) {
        const shrunk = this._shrinkToLimits(nowMs, valuations, { decisions: [] });
        review = { breaches, shrunk, exposures: exp };
      } else {
        review = { breaches: [], exposures: exp };
      }
    }
    this.decisions.push({ at: nowMs, eventId: event.id, action: 'fill_applied', contract: event.payload.contract, review });
    return { ok: true, fill: fillRec, quote, review };
  }

  handleCancelReply(event) {
    const res = this.exchange.applyCancelReply(event);
    if (!res.ok) this.decisions.push({ at: ms(event.observedAt), eventId: event.id, action: 'cancel_reply_unknown', reason: Reason.CANCEL_UNKNOWN_QUOTE });
    return res;
  }

  handleHedgeFill(event) {
    const matched = this.hedge.applyHedgeFillEvent(event);
    const rec = this.account.applyHedgeFill(event, { orderId: matched.order.id, matched: matched.matched });
    return { matched, fill: rec };
  }

  // ---- 查询 ----
  queryQuote(quoteId) {
    const q = this.exchange.findQuote(quoteId);
    if (!q) return null;
    return { ...q, basis: q.basis };
  }
  queryFill(eventId) {
    return this.account.fills.find((f) => f.eventId === eventId)
      ?? this.account.hedgeFills.find((f) => f.eventId === eventId) ?? null;
  }
  queryContract(contractId) {
    const nowMs = this.lastCycle?.at ?? 0;
    return {
      contract: this.account.options.get(contractId),
      enabled: this.enabled.has(contractId),
      position: this.account.position(contractId),
      liveQuotes: this.exchange.liveQuotes(nowMs, this.config.quoteTtlMs).filter((q) => q.contract === contractId),
    };
  }

  // 费用后损益与风险快照
  pnlSnapshot(nowMs = this.lastCycle?.at ?? Date.now()) {
    const spotRes = this.market.latestVisibleSpot(nowMs);
    const optionValue = new Map();
    let mark = null;
    if (spotRes.ok) {
      const surfaceRes = this._resolveSurface(nowMs);
      if (surfaceRes.ok) {
        const { valuations } = this._buildValuations(nowMs, surfaceRes.snapshot, spotRes.spot);
        for (const [id, v] of valuations) optionValue.set(id, toString(quantize(v.adjustedPrice, 6), 6));
        mark = { spot: spotRes.spot.raw, surfaceVersion: surfaceRes.snapshot.version };
      }
    }
    const fees = this.account.totalFeesCents();
    const realized = this.account.realizedPnlCents();
    let equity = null;
    if (optionValue.size && spotRes.ok) {
      equity = this.account.equityCents({
        spotYuan: toString(spotRes.spot.ask, 2),
        optionValueYuanById: optionValue,
      });
    }
    const lastLive = this.lastCycle?.exposures ?? null;
    return {
      at: nowMs,
      mark,
      cashCents: this.account.cashCents.toString(),
      underlying: this.account.underlying.toString(),
      optionPositions: [...this.account.positions.entries()].map(([id, p]) => ({ contract: id, qty: p.qty.toString() })),
      totalFeesCents: fees.toString(),
      realizedPnlCents: realized.toString(),
      realizedPnlAfterFeesCents: (realized - fees).toString(),
      equity: equity ? {
        cashCents: equity.cashCents.toString(),
        stockCents: equity.stockCents.toString(),
        optionCents: equity.optionCents.toString(),
        equityCents: equity.equityCents.toString(),
        initialEquityCents: equity.initialEquityCents.toString(),
        pnlCents: (equity.equityCents - equity.initialEquityCents).toString(),
        pnlAfterFeesCents: (equity.equityCents - equity.initialEquityCents - fees).toString(),
      } : null,
      hedge: {
        inFlightQty: this.hedge.inFlightQty().toString(),
        orders: this.hedge.orders,
        lastGap: this.lastCycle?.hedge?.gap ?? null,
      },
      worstCaseExposure: lastLive,
      settlements: this.account.settlements,
    };
  }
}
