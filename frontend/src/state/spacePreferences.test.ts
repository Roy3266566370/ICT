import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SUBJECT_OPTIONS, subjectLabelToCategory } from './spacePreferences.ts';

test('定象坊优先学科包含完整六大领域并一一映射为标本柜分类', () => {
  assert.deepEqual([...DEFAULT_SUBJECT_OPTIONS], [
    '高等数学',
    '线性代数',
    '大学物理',
    '408 专题',
    '深度学习',
    '办公决策',
  ]);
  assert.equal(subjectLabelToCategory('高等数学'), 'calculus');
  assert.equal(subjectLabelToCategory('线性代数'), 'linalg');
  assert.equal(subjectLabelToCategory('大学物理'), 'mechanics');
  assert.equal(subjectLabelToCategory('408 专题'), 'lab408');
  assert.equal(subjectLabelToCategory('408 计算机'), 'lab408');
  assert.equal(subjectLabelToCategory('深度学习'), 'deep');
  assert.equal(subjectLabelToCategory('办公决策'), 'business');
  assert.equal(subjectLabelToCategory('未知学科'), 'calculus');
});
