// 本地合成交易所：只接收做市台的报价/撤单/对冲请求并维护订单状态，
// 成交只通过 fill 事件或撮合方法产生。回报 pending 不等于撤单成功。
export class SimExchange {
  constructor() {
    this.quotes = new Map(); // quoteId -> 方向化报价记录
    this.hedgeOrders = new Map();
    this.reports = [];
    this._seq = 0;
  }

  nextQuoteId(contractId, version) {
    this._seq += 1;
    return `QV${version}-${contractId}-${this._seq}`;
  }

  placeSide(sideQuote) {
    const stored = { ...sideQuote, status: 'working', fills: [], cancelPending: false };
    this.quotes.set(stored.id, stored);
    return stored;
  }

  // 改单：旧报价先发撤单请求但在回报到达前仍在挂；新报价同时入簿
  requestReplace(parentOldIds, newSides, at) {
    for (const id of parentOldIds) {
      const old = this.quotes.get(id);
      if (!old) continue;
      old.status = 'cancel_requested';
      this.reports.push({ kind: 'cancel_request', quoteId: id, at });
    }
    return newSides.map((s) => this.placeSide(s));
  }

  requestCancel(quoteId, at) {
    const q = this.quotes.get(quoteId);
    if (!q) return null;
    q.status = 'cancel_requested';
    this.reports.push({ kind: 'cancel_request', quoteId, at });
    return q;
  }

  // cancel_reply 事实：只有明确 accepted/done/paid/settled 才视为已撤，
  // pending 或未知状态下旧报价仍在挂，风险必须继续计入。
  applyCancelReply(reply) {
    const matches = [...this.quotes.values()].filter(
      (q) => q.surfaceVersion === reply.payload.quoteVersion && q.contract === reply.payload.contract);
    if (matches.length === 0) return { ok: false, quotes: [] };
    const terminal = ['accepted', 'done', 'paid', 'settled'];
    const isTerminal = terminal.includes(String(reply.payload.status).toLowerCase());
    for (const q of matches) {
      q.cancelStatus = reply.payload.status;
      if (isTerminal) {
        q.status = 'cancelled';
        q.cancelledAt = Date.parse(reply.observedAt);
      } else {
        q.cancelPending = true;
        if (q.status === 'cancel_requested') q.status = 'working';
      }
      this.reports.push({ kind: 'cancel_reply', quoteId: q.id, status: reply.payload.status, at: Date.parse(reply.observedAt) });
    }
    return { ok: true, quotes: matches, terminal: isTerminal };
  }

  findQuote(id) { return this.quotes.get(id) ?? null; }

  findByVersionAndContract(version, contractId) {
    for (const q of this.quotes.values()) {
      if (q.surfaceVersion === version && q.contract === contractId &&
          q.status !== 'cancelled' && q.status !== 'filled' && q.status !== 'expired') return q;
    }
    return null;
  }

  findAllByVersionAndContract(version, contractId, side = null) {
    return [...this.quotes.values()].filter(
      (q) => q.surfaceVersion === version && q.contract === contractId && (side === null || q.side === side));
  }

  liveQuotes(nowMs, ttlMs) {
    return [...this.quotes.values()].filter((q) => {
      if (q.status === 'cancelled' || q.status === 'filled' || q.status === 'expired') return false;
      if (nowMs - q.placedAt > ttlMs) return false;
      return true;
    });
  }

  // 期权成交事实校验：必须匹配在挂报价、方向一致、数量不超剩余
  applyOptionFill(fill) {
    const sameContract = this.findAllByVersionAndContract(fill.payload.quoteVersion, fill.payload.contract)
      .filter((q) => q.status !== 'cancelled' && q.status !== 'expired');
    if (sameContract.length === 0) return { ok: false, reason: 'FILL_UNKNOWN_QUOTE' };
    const candidates = sameContract.filter((q) => q.side === fill.payload.side);
    if (candidates.length === 0) return { ok: false, reason: 'FILL_SIDE_MISMATCH', quotes: sameContract };
    const q = candidates.find((x) => BigInt(x.qty) - BigInt(x.filledQty) >= BigInt(fill.payload.qty))
      ?? candidates[0];
    const remaining = BigInt(q.qty) - BigInt(q.filledQty);
    if (BigInt(fill.payload.qty) > remaining) return { ok: false, reason: 'FILL_SIZE_EXCEEDED', quote: q, remaining };
    q.filledQty = (BigInt(q.filledQty) + BigInt(fill.payload.qty)).toString();
    q.fills.push(fill.id);
    if (BigInt(q.filledQty) >= BigInt(q.qty)) q.status = 'filled';
    return { ok: true, quote: q };
  }

  // 立即撮合对冲请求（本地模拟：按当前深度成交，可部分成交，零深度留在途）
  executeHedge(order, spot) {
    const depth = BigInt(spot.depth);
    const want = BigInt(order.qty);
    const fillQty = depth <= 0n ? 0n : (want < depth ? want : depth);
    const stored = {
      ...order,
      status: fillQty === 0n ? 'working' : (fillQty >= want ? 'filled' : 'partially_filled'),
      filledQty: fillQty.toString(),
      spotEventId: spot.eventId,
    };
    this.hedgeOrders.set(stored.id, stored);
    return stored;
  }

  expireQuotes(nowMs, ttlMs) {
    const out = [];
    for (const q of this.quotes.values()) {
      if (['working', 'replace_requested', 'cancel_requested'].includes(q.status) && nowMs - q.placedAt > ttlMs) {
        q.status = 'expired';
        out.push(q);
      }
    }
    return out;
  }
}
