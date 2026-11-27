// 集成测试共用构造器：合成事件、合约与账户，时间统一用固定 UTC 时钟。
export const T0 = '2026-11-27T02:00:00Z';
let seq = 0;
export function nextId(prefix) {
  seq += 1;
  return `${prefix}${String(seq).padStart(3, '0')}`;
}
export function resetSeq() { seq = 0; }

export function spotEvent({ at, bid, ask, depth, published = at }) {
  return { id: nextId('e'), sequence: seq, observedAt: at, type: 'spot', payload: { bid, ask, depth, published } };
}
export function surfaceEvent({ at, version, nodes, ratesBps = 200, published = at }) {
  return { id: nextId('e'), sequence: seq, observedAt: at, type: 'vol_surface', payload: { version, nodes, ratesBps, published } };
}
export function cycleEvent({ at, id }) {
  return { id: nextId('e'), sequence: seq, observedAt: at, type: 'quote_cycle', payload: { id } };
}
export function fillEvent({ at, contract, side, qty, price, quoteVersion }) {
  return { id: nextId('e'), sequence: seq, observedAt: at, type: 'option_fill', payload: { contract, side, qty, price, quoteVersion } };
}
export function cancelReplyEvent({ at, contract, quoteVersion, status }) {
  return { id: nextId('e'), sequence: seq, observedAt: at, type: 'cancel_reply', payload: { contract, quoteVersion, status } };
}
export function hedgeFillEvent({ at, side, qty, price, underlying = 'U' }) {
  return { id: nextId('e'), sequence: seq, observedAt: at, type: 'hedge_fill', payload: { underlying, side, qty, price } };
}

export function entities(overrides = {}) {
  return {
    underlying: { id: 'U', lot: '10' },
    options: [
      { id: 'C90', strike: '90', type: 'call', expiry: '2026-12-18', multiplier: '100' },
      { id: 'C100', strike: '100', type: 'call', expiry: '2026-12-18', multiplier: '100' },
      { id: 'C110', strike: '110', type: 'call', expiry: '2026-12-18', multiplier: '100' },
    ],
    riskLimits: { delta: '500', gamma: '200', vega: '300', cash: '100000' },
    account: { cash: '100000', underlying: '100', positions: [] },
    ...overrides,
  };
}

export function flatNodes(vol = '0.2') {
  return [90, 100, 110].map((K) => ({ strike: String(K), vol }));
}

// 驱动一组事件经过服务
export function drive(svc, events) {
  const out = [];
  for (const e of events) {
    if (e.type === 'spot' || e.type === 'vol_surface') out.push(svc.ingest(e));
    else if (e.type === 'quote_cycle') out.push(svc.runCycle(e));
    else if (e.type === 'option_fill') out.push(svc.handleOptionFill(e));
    else if (e.type === 'cancel_reply') out.push(svc.handleCancelReply(e));
    else if (e.type === 'hedge_fill') out.push(svc.handleHedgeFill(e));
  }
  return out;
}
