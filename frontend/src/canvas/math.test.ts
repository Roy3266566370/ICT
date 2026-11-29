import test from 'node:test';
import assert from 'node:assert/strict';
import { fmt } from './math.ts';

test('fmt 在 digits=0 时完整保留整数末尾零，且正确归一化负零与非有限数', () => {
  assert.equal(fmt(30, 0), '30');
  assert.equal(fmt(100, 0), '100');
  assert.equal(fmt(360, 0), '360');
  assert.equal(fmt(-20, 0), '-20');
  assert.equal(fmt(-0.1, 0), '0');
  assert.equal(fmt(0, 0), '0');
  assert.equal(fmt(10.5, 2), '10.5');
  assert.equal(fmt(10.50, 2), '10.5');
  assert.equal(fmt(100, 2), '100');
  assert.equal(fmt(-0.001, 2), '0');
  assert.equal(fmt(Number.NaN, 2), '—');
  assert.equal(fmt(Number.POSITIVE_INFINITY, 0), '—');
});
