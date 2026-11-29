import test from 'node:test';
import assert from 'node:assert/strict';
import { clampCanvasNodeSize } from './types.ts';

test('节点尺寸钳制在后端可保存范围内', () => {
  const node = clampCanvasNodeSize({ w: 5000, h: 10 });
  assert.equal(node.w, 2400);
  assert.equal(node.h, 80);
  const small = clampCanvasNodeSize({ w: 20, h: 5000 });
  assert.equal(small.w, 160);
  assert.equal(small.h, 2400);
});
