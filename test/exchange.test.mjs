import test from 'node:test';
import assert from 'node:assert/strict';
import { SimExchange } from '../src/exchange.mjs';

function sideQuote(over = {}) {
  return {
    id: 'Q1:ask', parentId: 'Q1', cycleId: 'C', contract: 'C100', side: 'sell',
    price: '2.00', qty: '3', filledQty: '0', placedAt: 0, expiresAt: 30000,
    surfaceVersion: 1, feeCentsPerContract: 2, multiplier: '100', basis: {}, ...over,
  };
}

test('成交校验：未知报价、方向不符、超量分别给出原因', () => {
  const ex = new SimExchange();
  ex.placeSide(sideQuote());
  const now = 1000;
  assert.equal(ex.liveQuotes(now, 30000).length, 1);

  const unknown = ex.applyOptionFill({
    observedAt: new Date(now).toISOString(),
    payload: { contract: 'C100', side: 'sell', qty: '1', price: '2', quoteVersion: 9 },
  });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.reason, 'FILL_UNKNOWN_QUOTE');

  const mismatch = ex.applyOptionFill({
    observedAt: new Date(now).toISOString(),
    payload: { contract: 'C100', side: 'buy', qty: '1', price: '1.9', quoteVersion: 1 },
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.reason, 'FILL_SIDE_MISMATCH');

  const over = ex.applyOptionFill({
    observedAt: new Date(now).toISOString(),
    payload: { contract: 'C100', side: 'sell', qty: '4', price: '2', quoteVersion: 1 },
  });
  assert.equal(over.ok, false);
  assert.equal(over.reason, 'FILL_SIZE_EXCEEDED');
  assert.equal(over.remaining, 3n);

  const ok = ex.applyOptionFill({
    id: 'f1', observedAt: new Date(now).toISOString(),
    payload: { contract: 'C100', side: 'sell', qty: '2', price: '2', quoteVersion: 1 },
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.quote.filledQty, '2');
  assert.deepEqual(ok.quote.fills, ['f1']);
});

test('撤单 pending 不撤单，accepted 才终态', () => {
  const ex = new SimExchange();
  ex.placeSide(sideQuote());
  ex.applyCancelReply({
    observedAt: new Date(1000).toISOString(),
    payload: { contract: 'C100', quoteVersion: 1, status: 'pending' },
  });
  let q = ex.findQuote('Q1:ask');
  assert.notEqual(q.status, 'cancelled');
  assert.equal(q.cancelPending, true);
  ex.applyCancelReply({
    observedAt: new Date(2000).toISOString(),
    payload: { contract: 'C100', quoteVersion: 1, status: 'accepted' },
  });
  q = ex.findQuote('Q1:ask');
  assert.equal(q.status, 'cancelled');
});
