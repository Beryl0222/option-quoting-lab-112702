import test from 'node:test';
import assert from 'node:assert/strict';
import { fixed, add, sub, mul, div, toString, quantize, yuanToCents, centsToYuan, cmp } from '../src/decimal.mjs';

test('定点十进制：字符串输入不被二进制浮点改写', () => {
  assert.equal(toString(fixed('0.1')), '0.1');
  assert.equal(toString(add('0.1', '0.2')), '0.3');
  assert.equal(toString(sub('1', '0.999999999999')), '0.000000000001');
  assert.equal(toString(mul('0.07', '100')), '7');
  assert.equal(toString(div('1', '4')), '0.25');
  assert.equal(toString(div('1', '3')), '0.333333333333');
});

test('量化按最小跳价 half-up，负数按绝对值', () => {
  assert.equal(toString(quantize('1.005', 2)), '1.01');
  assert.equal(toString(quantize('1.004', 2)), '1');
  assert.equal(toString(quantize('-1.005', 2)), '-1.01');
  assert.equal(toString(quantize('2.345', 2)), '2.35');
});

test('元与分整数换算确定且可还原', () => {
  assert.equal(yuanToCents('102'), 10200n);
  assert.equal(yuanToCents('99.995'), 10000n); // half-up
  assert.equal(yuanToCents('0.01'), 1n);
  assert.equal(toString(centsToYuan(10200n), 2), '102.00');
  assert.equal(toString(centsToYuan(1n), 2), '0.01');
});

test('比较与极值', () => {
  assert.equal(cmp('1.5', '1.50'), 0);
  assert.equal(cmp('1.5', '1.6'), -1);
  assert.equal(toString(mul('99999999.99', '99999999.99')), '9999999998000000.0001');
});
