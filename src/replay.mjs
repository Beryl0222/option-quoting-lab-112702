// 会话回放：按 sequence 顺序处理事实事件，在统一虚拟时钟下驱动做市服务。
// 事实（spot/vol_surface/fill/cancel_reply/hedge_fill）与用户请求（quote_cycle）
// 严格区分；输出报告中估值（quotes/valuations）与真实成交（fills）分栏。
import { QuotingService } from './service.mjs';
import { Reason } from './reasons.mjs';

export function replay(session, config = {}) {
  const events = [...session.events].sort((a, b) => a.sequence - b.sequence);
  const svc = new QuotingService(session.entities, config);
  const trace = [];

  for (const event of events) {
    const entry = { sequence: event.sequence, id: event.id, type: event.type, observedAt: event.observedAt, result: null };
    switch (event.type) {
      case 'spot':
      case 'vol_surface':
        entry.result = svc.ingest(event);
        break;
      case 'quote_cycle':
        entry.result = svc.runCycle(event);
        break;
      case 'option_fill':
        entry.result = svc.handleOptionFill(event);
        break;
      case 'cancel_reply':
        entry.result = svc.handleCancelReply(event);
        break;
      case 'hedge_fill':
        entry.result = svc.handleHedgeFill(event);
        break;
      default:
        entry.result = { ok: false, reason: 'UNKNOWN_EVENT_TYPE' };
    }
    trace.push(entry);
  }

  const lastAt = events.length ? Date.parse(events[events.length - 1].observedAt) : Date.now();
  const report = buildReport(svc, session, trace, lastAt);
  return { service: svc, report, trace };
}

function bigintSafe() {
  return (_k, v) => (typeof v === 'bigint' ? v.toString() : v);
}

export function buildReport(svc, session, trace, lastAt) {
  const pnl = svc.pnlSnapshot(lastAt);
  return {
    schema: 'option-quoting-report/v1',
    synthetic: session.synthetic === true,
    generatedFrom: {
      entityOptions: session.entities.options.map((o) => o.id),
      eventCount: session.events.length,
      lastObservedAt: new Date(lastAt).toISOString(),
    },
    config: {
      edgeBps: svc.config.edgeBps,
      maxQuoteQty: svc.config.maxQuoteQty,
      quoteTtlMs: svc.config.quoteTtlMs,
      spotTtlMs: svc.config.spotTtlMs,
      paramTtlMs: svc.config.paramTtlMs,
      tolerancePct: svc.config.tolerancePct,
      maxUnderlying: svc.config.maxUnderlying,
    },
    // 估值输出：报价周期、每档报价与曲面审计（非真实成交）
    valuation: {
      cycles: svc.cycles.map((c) => ({
        cycleId: c.cycleId,
        at: new Date(c.at).toISOString(),
        quotes: c.quotes,
        blocked: c.blocked,
        decisions: c.decisions,
        exposures: c.exposures,
        hedge: c.hedge,
        settlements: c.settlements,
      })),
      quoteBook: svc.quoteBook,
      valuationSnapshots: [...svc.valuationCache.entries()].map(([cycleId, snap]) => ({ cycleId, ...snap })),
      decisions: svc.decisions,
    },
    // 真实成交输出：期权成交、对冲成交、结算与账户头寸
    fills: {
      optionFills: svc.account.fills,
      hedgeFills: svc.account.hedgeFills,
      settlements: svc.account.settlements,
      positions: [...svc.account.positions.entries()]
        .map(([contract, p]) => ({ contract, qty: p.qty.toString(), lots: p.lots.length, settled: !!p.settled })),
      underlying: svc.account.underlying.toString(),
    },
    exchange: {
      liveQuotes: svc.exchange.liveQuotes(lastAt, svc.config.quoteTtlMs).map((q) => ({
        id: q.id, contract: q.contract, side: q.side, price: q.price,
        qty: q.qty, filledQty: q.filledQty, status: q.status, cancelPending: q.cancelPending,
        surfaceVersion: q.surfaceVersion, expiresAt: new Date(q.expiresAt).toISOString(),
      })),
      allQuoteCount: svc.exchange.quotes.size,
      hedgeOrders: [...svc.exchange.hedgeOrders.values()],
      cancelReports: svc.exchange.reports,
    },
    pnl,
    eventTrace: trace.map((t) => ({
      sequence: t.sequence, id: t.id, type: t.type, observedAt: t.observedAt,
      ok: t.result?.ok !== false,
      reason: t.result?.reason ?? (t.result?.blocked?.length ? 'BLOCKED' : undefined),
    })),
  };
}

export { bigintSafe, Reason };
