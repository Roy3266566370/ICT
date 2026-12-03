import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CUSTOM_BLOCKS_KEY, customBlockBadge, exportBlueprintPackage, instantiateCustomBlock, listCustomBlocks,
  findSimilarCustomBlock, parseBlueprintPackage, recordToCloudBlueprintInput, removeCustomBlock,
  saveCustomAiRuleBlock, saveCustomBlock, setCustomBlockScope,
} from './customBlocks.ts';
import { defaultAiRulePayload } from './aiRuleBlock.ts';
import type { CompositeSub } from './types.ts';

class MemoryStorage implements Storage {
  private data = new Map<string, string>();
  get length() { return this.data.size; }
  clear() { this.data.clear(); }
  getItem(key: string) { return this.data.get(key) ?? null; }
  key(index: number) { return [...this.data.keys()][index] ?? null; }
  removeItem(key: string) { this.data.delete(key); }
  setItem(key: string, value: string) { this.data.set(key, String(value)); }
}

const sub: CompositeSub = {
  nodes: [
    { id: 'pi_a', type: 'portIn', x: 10, y: 20, params: {} },
    { id: 'r_a', type: 'rotor', x: 80, y: 60, params: { theta: 0.25 } },
    { id: 'po_a', type: 'portOut', x: 160, y: 70, params: {} },
  ],
  wires: [
    { id: 'w_a', from: 'pi_a', to: 'r_a', toPort: 'in' },
    { id: 'w_b', from: 'r_a', to: 'po_a' },
  ],
  ports: [
    { id: 'pi_a', dir: 'in', label: '标量输入', kind: 'scalar' },
    { id: 'po_a', dir: 'out', label: '矩阵输出', kind: 'matrix2' },
  ],
};

test('我的积木库可跨画布保存、列出、实例化和删除', () => {
  const previous = globalThis.localStorage;
  const storage = new MemoryStorage();
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
  try {
    const saved = saveCustomBlock('旋转 0.25 圈', sub);
    const listed = listCustomBlocks();
    assert.equal(listed.length, 1);
    assert.equal(listed[0]!.title, '旋转 0.25 圈');
    assert.equal(saved.id, listed[0]!.id);
    assert.match(storage.getItem(CUSTOM_BLOCKS_KEY) ?? '', /旋转 0.25 圈/);

    const node = instantiateCustomBlock(listed[0]!, 300, 200);
    assert.equal(node.type, 'composite');
    assert.equal(node.text, '旋转 0.25 圈');
    assert.equal(node.x, 300);
    assert.equal(node.y, 200);
    const cloned = node.sub!;
    const inner = cloned.nodes.find((item) => item.type === 'rotor')!;
    assert.ok(inner.x >= 300 && inner.y >= 200);
    const outPort = cloned.ports.find((port) => port.dir === 'out')!;
    assert.ok(cloned.nodes.some((item) => item.id === outPort.id && item.type === 'portOut'));
    assert.ok(cloned.wires.every((wire) => cloned.nodes.some((item) => item.id === wire.from)));
    assert.ok(cloned.wires.every((wire) => cloned.nodes.some((item) => item.id === wire.to)));
    assert.notEqual(inner.id, 'r_a');

    removeCustomBlock(saved.id);
    assert.equal(listCustomBlocks().length, 0);
  } finally {
    if (previous === undefined) delete (globalThis as { localStorage?: Storage }).localStorage;
    else Object.defineProperty(globalThis, 'localStorage', { value: previous, configurable: true });
  }
});

test('我的积木库忽略损坏的本地数据', () => {
  const previous = globalThis.localStorage;
  const storage = new MemoryStorage();
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
  try {
    storage.setItem(CUSTOM_BLOCKS_KEY, '{broken');
    assert.deepEqual(listCustomBlocks(), []);
    storage.setItem(CUSTOM_BLOCKS_KEY, JSON.stringify([{ id: 'x', title: '坏积木', createdAt: 1, sub: {} }]));
    assert.deepEqual(listCustomBlocks(), []);
  } finally {
    if (previous === undefined) delete (globalThis as { localStorage?: Storage }).localStorage;
    else Object.defineProperty(globalThis, 'localStorage', { value: previous, configurable: true });
  }
});


test('我的积木库支持直接保存并实例化单块自建 AI 积木', () => {
  const previous = globalThis.localStorage;
  const storage = new MemoryStorage();
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
  try {
    const payload = defaultAiRulePayload();
    const saved = saveCustomAiRuleBlock('自定义二次函数', payload, { a: 2 }, '测试数据');
    const listed = listCustomBlocks();
    assert.equal(listed.length, 1);
    assert.equal(listed[0]!.kind, 'aiRule');
    assert.equal(customBlockBadge(listed[0]!), '自建积木');

    const node = instantiateCustomBlock(listed[0]!, 180, 240);
    assert.equal(node.type, 'aiRuleBlock');
    assert.equal(node.params.a, 2);
    assert.equal(node.text, '测试数据');
    assert.ok(node.payload?.includes('自定义二次函数'));

    removeCustomBlock(saved.id);
    assert.equal(listCustomBlocks().length, 0);
  } finally {
    setCustomBlockScope('guest');
    if (previous === undefined) delete (globalThis as { localStorage?: Storage }).localStorage;
    else Object.defineProperty(globalThis, 'localStorage', { value: previous, configurable: true });
  }
});

test('我的积木库按账号 scope 隔离，且兼容新旧导出包导入', () => {
  const previous = globalThis.localStorage;
  const storage = new MemoryStorage();
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
  try {
    setCustomBlockScope('user:usr_alice');
    const aliceBlock = saveCustomBlock('Alice 专属积木', sub);
    assert.equal(listCustomBlocks().length, 1);

    setCustomBlockScope('user:usr_bob');
    assert.equal(listCustomBlocks().length, 0);

    setCustomBlockScope('guest');
    assert.equal(listCustomBlocks().length, 0);

    const pkg = exportBlueprintPackage([{ ...aliceBlock, source: 'cloud' }]);
    assert.equal(pkg.format, 'wanxiang-blueprints');
    assert.equal(pkg.items[0]!.source, undefined);
    const parsedStd = parseBlueprintPackage(JSON.stringify(pkg));
    assert.equal(parsedStd.length, 1);
    assert.equal(parsedStd[0]!.title, 'Alice 专属积木');

    const legacyBackup = JSON.stringify({
      schema: 'wanxiang-custom-blocks-v1',
      exported_at: '2026-11-01T00:00:00.000Z',
      blocks: [aliceBlock],
    });
    const parsedLegacy = parseBlueprintPackage(legacyBackup);
    assert.equal(parsedLegacy.length, 1);
    assert.equal(parsedLegacy[0]!.title, 'Alice 专属积木');
  } finally {
    setCustomBlockScope('guest');
    if (previous === undefined) delete (globalThis as { localStorage?: Storage }).localStorage;
    else Object.defineProperty(globalThis, 'localStorage', { value: previous, configurable: true });
  }
});

test('积木库同名/高相似检测与覆盖更新不重复膨胀', () => {
  const previous = globalThis.localStorage;
  const storage = new MemoryStorage();
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
  try {
    const payload = defaultAiRulePayload();
    const first = saveCustomAiRuleBlock('弹簧振子', payload);
    assert.equal(findSimilarCustomBlock(' 弹簧-振子! ', listCustomBlocks())?.id, first.id);
    assert.equal(findSimilarCustomBlock('弹簧振子实验', listCustomBlocks())?.id, first.id);
    assert.equal(findSimilarCustomBlock('完全不同的模型', listCustomBlocks()), null);

    const updated = saveCustomAiRuleBlock('弹簧振子', payload, undefined, undefined, undefined, { overwriteId: first.id });
    assert.equal(updated.id, first.id);
    assert.equal(listCustomBlocks().length, 1);
    assert.equal(recordToCloudBlueprintInput(updated).id, first.id);
  } finally {
    setCustomBlockScope('guest');
    if (previous === undefined) delete (globalThis as { localStorage?: Storage }).localStorage;
    else Object.defineProperty(globalThis, 'localStorage', { value: previous, configurable: true });
  }
});
