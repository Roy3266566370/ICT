import assert from 'node:assert/strict';
import test from 'node:test';

import {
  applyComposePlan, buildComposeCatalog, buildStarterExperimentForRule, composeNodeHeight,
  composeTopologyDepths, resolveNodeOverlaps, type AiComposePlan, type ComposePlanWire,
} from './aiCompose.ts';
import { aiRulePorts, defaultAiRulePayload, parseAiRulePayload, serializeAiRulePayload } from './aiRuleBlock.ts';
import { attentionPanorama } from '../../e2e/fixtures/attentionPanorama.ts';
import type { CustomBlockRecord } from './customBlocks.ts';
import type { NodeDef } from './nodes.tsx';
import type { CanvasDoc, CanvasNode, NodeType, PortSpec } from './types.ts';

const MOCK_DEFS: Partial<Record<NodeType, NodeDef>> = {
  slider: {
    title: '滑杆源',
    badge: '源',
    outputs: [{ id: 'out', label: 'v', kind: 'scalar' }],
    Body: () => null as never,
  },
  rotor: {
    title: '旋转器',
    badge: '变换',
    inputs: [{ id: 'in', label: 'θ', kind: 'scalar' }],
    outputs: [{ id: 'out', label: 'R', kind: 'matrix2' }],
    Body: () => null as never,
  },
  fieldView: {
    title: '向量场',
    badge: '视图',
    inputs: [{ id: 'in', label: 'M', kind: 'matrix2' }],
    Body: () => null as never,
  },
  springOsc: {
    title: '弹簧振子',
    badge: '源',
    outputs: [{ id: 'out', label: '质点', kind: 'body' }],
    Body: () => null as never,
  },
  energyMeter: {
    title: '能量表',
    badge: '视图',
    inputs: [{ id: 'in', label: '质点', kind: 'body' }],
    Body: () => null as never,
  },
  delayRegister: {
    title: '延迟寄存器',
    badge: '变换',
    inputs: [{ id: 'next', label: '下拍', kind: 'scalar' }],
    outputs: [{ id: 'out', label: '当前', kind: 'scalar' }],
    Body: () => null as never,
  },
};

const resolvePorts = (node: CanvasNode, dir: 'in' | 'out'): readonly PortSpec[] =>
  (dir === 'in' ? MOCK_DEFS[node.type]?.inputs : MOCK_DEFS[node.type]?.outputs) ?? [];

let seq = 0;
const createNode = (type: NodeType, x: number, y: number): CanvasNode => ({
  id: `new_${++seq}`,
  type,
  x,
  y,
  params: {},
});

test('aiCompose: 自动搭整套实验、过滤不兼容连线并按拓扑层级从左到右排布', () => {
  const catalog = buildComposeCatalog(MOCK_DEFS);
  assert.ok(catalog.some((c) => c.type === 'springOsc'));

  const emptyDoc: CanvasDoc = { version: 1, title: '空白画布', zoom: 1, nodes: [], wires: [], strokes: [] };
  const plan: AiComposePlan = {
    title: '弹簧与旋转演示',
    summary: '滑杆驱动旋转器输出到向量场，过滤一条不兼容的跨类型连线',
    add_nodes: [
      { ref: 's1', type: 'slider', label: '转角', params: { v: 0.25 } },
      { ref: 'r1', type: 'rotor' },
      { ref: 'v1', type: 'fieldView' },
      { ref: 'bad', type: 'unknownType' },
    ],
    wires: [
      { from: 's1', fromPort: 'out', to: 'r1', toPort: 'in' },
      { from: 'r1', fromPort: 'out', to: 'v1', toPort: 'in' },
      // 不兼容：scalar 不能直连 matrix2
      { from: 's1', fromPort: 'out', to: 'v1', toPort: 'in' },
    ],
  };

  const applied = applyComposePlan(emptyDoc, plan, MOCK_DEFS, resolvePorts, createNode);
  assert.equal(applied.addedNodeIds.length, 3);
  assert.equal(applied.addedWireCount, 2);
  assert.equal(applied.skippedWireCount, 1);
  assert.equal(applied.skippedWires.length, 1);
  assert.match(applied.skippedWires[0]?.reason ?? '', /端口类型不兼容/);
  assert.match(applied.skippedWires[0]?.reason ?? '', /matrix2/);
  assert.equal(applied.doc.title, '弹簧与旋转演示');

  // 紧凑三列：slider(x) < rotor(x) < fieldView(x)，列距不外扩
  const [nSlider, nRotor, nView] = applied.doc.nodes;
  assert.ok(nSlider!.x < nRotor!.x && nRotor!.x < nView!.x);
  assert.ok(nRotor!.x - nSlider!.x <= 360);
});

test('aiCompose: 目录声明的多类型输入按并集接受连线', () => {
  const defs: Partial<Record<NodeType, NodeDef>> = {
    ...MOCK_DEFS,
    universalStageView: {
      title: '通用舞台', badge: '视图', width: 400,
      inputs: [{ id: 'in', label: '实验量', kind: 'scalar|series|customFrames' as PortSpec['kind'] }],
      Body: () => null as never,
    },
  };
  const plan: AiComposePlan = {
    title: '并集端口',
    summary: '标量应能进入通用舞台',
    add_nodes: [{ ref: 's', type: 'slider' }, { ref: 'v', type: 'universalStageView' }],
    wires: [{ from: 's', fromPort: 'out', to: 'v', toPort: 'in' }],
  };
  const applied = applyComposePlan({ version: 1, title: '空白画布', zoom: 1, nodes: [], wires: [], strokes: [] },
    plan, defs, (node, dir) => (dir === 'in' ? defs[node.type]?.inputs : defs[node.type]?.outputs) ?? [],
    createNode);
  assert.equal(applied.addedWireCount, 1);
  assert.equal(applied.skippedWireCount, 0);
});

test('aiCompose: 不兼容连线逐条给出结构化过滤原因', () => {
  const plan: AiComposePlan = {
    title: '过滤原因',
    summary: '滑杆的标量不能接入能量表的质点输入',
    add_nodes: [
      { ref: 's1', type: 'slider', label: '速率', params: { v: 0.3 } },
      { ref: 'm1', type: 'energyMeter' },
    ],
    wires: [
      { from: 's1', fromPort: 'out', to: 'm1', toPort: 'in' },
      { from: 's1', fromPort: 'out', to: 'm1', toPort: 'bogus' },
    ],
  };
  const applied = applyComposePlan({ version: 1, title: '空白画布', zoom: 1, nodes: [], wires: [], strokes: [] },
    plan, MOCK_DEFS, resolvePorts, createNode);
  assert.equal(applied.addedWireCount, 0);
  assert.equal(applied.skippedWireCount, 2);
  const reasons = applied.skippedWires.map((wire) => wire.reason).join(' | ');
  assert.match(reasons, /端口类型不兼容/);
  assert.match(reasons, /缺少输入端口/);
});

test('aiCompose: 帮已有散落积木自动连线，并允许经过 delayRegister 的反馈环', () => {
  const doc: CanvasDoc = {
    version: 1,
    title: '散落积木',
    zoom: 1,
    strokes: [],
    nodes: [
      { id: 'exist_osc', type: 'springOsc', x: 50, y: 50, params: {} },
      { id: 'exist_meter', type: 'energyMeter', x: 350, y: 50, params: {} },
      { id: 'reg1', type: 'delayRegister', x: 50, y: 300, params: { init: 1 } },
      { id: 'reg2', type: 'delayRegister', x: 350, y: 300, params: { init: 2 } },
    ],
    wires: [],
  };
  const plan: AiComposePlan = {
    title: '自动连线',
    summary: '连接弹簧振子与能量表，并形成双寄存器反馈环',
    add_nodes: [],
    wires: [
      { from: 'exist_osc', fromPort: 'out', to: 'exist_meter', toPort: 'in' },
      { from: 'reg1', fromPort: 'out', to: 'reg2', toPort: 'next' },
      { from: 'reg2', fromPort: 'out', to: 'reg1', toPort: 'next' },
    ],
  };
  const applied = applyComposePlan(doc, plan, MOCK_DEFS, resolvePorts, createNode);
  assert.equal(applied.addedNodeIds.length, 0);
  assert.equal(applied.addedWireCount, 3);
  assert.equal(applied.skippedWireCount, 0);
});


const rule = {
  ...defaultAiRulePayload(),
  inputs: [{ id: 'rate', label: '速率', kind: 'scalar' as const }],
  outputs: [{ id: 'trend', label: '趋势', kind: 'series' as const }],
};
const personal: CustomBlockRecord[] = [
  { id: 'rule', kind: 'aiRule', title: '我的规则', createdAt: 1, payload: serializeAiRulePayload(rule), params: { rate: 0.5 } },
  { id: 'old', title: '旧封装', createdAt: 2, sub: { nodes: [], wires: [], ports: [
    { id: 'feed', label: '数据', kind: 'series', dir: 'in', nodeId: 'boundary' },
  ] } },
];
const blank: CanvasDoc = { version: 1, title: '空白画布', zoom: 1, nodes: [], wires: [], strokes: [] };
const defs: Partial<Record<NodeType, NodeDef>> = {
  ...MOCK_DEFS,
  universalStageView: {
    title: '通用舞台', badge: '视图', width: 400,
    inputs: [{ id: 'in', label: '实验量', accepts: ['series', 'scalar', 'customFrames'] }],
    Body: () => null as never,
  } satisfies NodeDef,
};
const ports = (node: CanvasNode, dir: 'in' | 'out'): readonly PortSpec[] => {
  if (node.type === 'aiRuleBlock') return aiRulePorts(parseAiRulePayload(node.payload), dir);
  return (dir === 'in' ? defs[node.type]?.inputs : defs[node.type]?.outputs) ?? [];
};

test('personal catalog uses precise runtime ports and supports older composites', () => {
  const items = buildComposeCatalog(MOCK_DEFS, personal).filter((item) => item.source === 'custom');
  assert.deepEqual(items.map((item) => item.type), ['custom:old', 'custom:rule']);
  assert.deepEqual(items[0]?.inputs, [{ id: 'feed', label: '数据', kind: 'series' }]);
  assert.deepEqual(items[1]?.inputs, rule.inputs);
  assert.ok(items[1]?.outputs.some((port) => port.id === 'trend' && port.kind === 'series'));
});

test('starter experiment and mixed apply preserve exact wires and reserve space for wide nodes', () => {
  const options = { customBlocks: personal, forgedPayloads: new Map([['rule', rule]]) };
  const starter = buildStarterExperimentForRule(rule, { rate: 0.75 });
  const applied = applyComposePlan(blank, starter, defs, ports, createNode, options);
  assert.equal(applied.addedWireCount, 2);
  const [core, source, view] = applied.doc.nodes;
  assert.equal(source?.params.v, 0.75);
  assert.equal(source?.type, 'slider');
  assert.equal(view?.type, 'universalStageView');
  assert.ok(source!.x < core!.x && core!.x + core!.w! < view!.x);

  const mixed = { ...starter, add_nodes: [...starter.add_nodes,
    { ref: 'saved', type: 'custom:rule', params: { rate: 1, extra: 4 } }],
    wires: [...starter.wires, { from: 'source0', fromPort: 'out', to: 'saved', toPort: 'rate' }] };
  const all = applyComposePlan(blank, mixed, defs, ports, createNode, options);
  assert.equal(all.addedWireCount, 3);
  assert.deepEqual(all.doc.nodes.at(-1)?.params, { rate: 1 });
  const partial = applyComposePlan(blank, mixed, defs, ports, createNode, { customBlocks: personal });
  assert.equal(partial.skippedWireCount, 2);
  assert.equal(partial.addedWireCount, 1);
});


test('catalog cap preserves generic sources and built-in physics instruments', () => {
  const overflow = Object.fromEntries(Array.from({ length: 120 }, (_, index) =>
    [`testBlock${index}`, MOCK_DEFS.slider]));
  const catalog = buildComposeCatalog({ ...overflow, ...MOCK_DEFS });
  assert.equal(catalog.length, 110);
  for (const type of ['slider', 'springOsc', 'energyMeter']) {
    assert.ok(catalog.some((item) => item.type === type));
  }
});

test('composeNodeHeight leaves enough room for stage-like panels and honours explicit height', () => {
  const stage = { id: 'v', type: 'universalStageView', x: 0, y: 0, params: {} } as CanvasNode;
  assert.ok(composeNodeHeight(stage) >= 340);
  const spring = { id: 's', type: 'springOsc', x: 0, y: 0, params: {} } as CanvasNode;
  assert.ok(composeNodeHeight(spring) >= 340);
  const slider = { id: 'k', type: 'slider', x: 0, y: 0, params: {} } as CanvasNode;
  assert.ok(composeNodeHeight(slider) < 340);
  const fixed = { id: 'f', type: 'springOsc', x: 0, y: 0, h: 512, params: {} } as CanvasNode;
  assert.equal(composeNodeHeight(fixed), 512);
  // 未知类型按徽标推断：视图/实验类 ≥ 340
  assert.ok(composeNodeHeight({ id: 'u', type: 'fieldView', x: 0, y: 0, params: {} } as CanvasNode, MOCK_DEFS) >= 340);
});

test('resolveNodeOverlaps pushes stacked cards apart on the same column and keeps 16px clear', () => {
  const nodes: CanvasNode[] = [
    { id: 'a', type: 'springOsc', x: 80, y: 100, w: 220, params: {} },
    // 与 a 同列，预估高度不足导致压住 a 的真实底部
    { id: 'b', type: 'universalStageView', x: 80, y: 340, w: 400, params: {} },
    // 另一列，不受影响
    { id: 'c', type: 'energyMeter', x: 600, y: 100, w: 236, params: {} },
  ];
  const boxes = new Map([
    ['a', { w: 220, h: 340 }],
    ['b', { w: 400, h: 340 }],
    ['c', { w: 236, h: 300 }],
  ]);
  const next = resolveNodeOverlaps(nodes, boxes, { minGap: 16 });
  const a = next.find((n) => n.id === 'a')!;
  const b = next.find((n) => n.id === 'b')!;
  const c = next.find((n) => n.id === 'c')!;
  assert.equal(a.y, 100);
  assert.equal(b.y, a.y + 340 + 16);
  assert.equal(c.y, 100);
  assert.equal(b.x, 80);
});

test('resolveNodeOverlaps only moves movable nodes and treats others as obstacles', () => {
  const nodes: CanvasNode[] = [
    { id: 'existing', type: 'universalStageView', x: 80, y: 100, w: 400, params: {} },
    { id: 'added', type: 'springOsc', x: 80, y: 200, w: 220, params: {} },
  ];
  const boxes = new Map([
    ['existing', { w: 400, h: 360 }],
    ['added', { w: 220, h: 340 }],
  ]);
  const next = resolveNodeOverlaps(nodes, boxes, { minGap: 16, movable: new Set(['added']) });
  assert.equal(next.find((n) => n.id === 'existing')!.y, 100);
  assert.equal(next.find((n) => n.id === 'added')!.y, 100 + 360 + 16);
});

test('composeTopologyDepths splits chains into distinct columns and keeps feedback edges from inflating', () => {
  const refs = ['clock', 'spring', 'trail', 'meter'];
  const wires: ComposePlanWire[] = [
    { from: 'clock', fromPort: 'out', to: 'spring', toPort: 't' },
    { from: 'spring', fromPort: 'out', to: 'trail', toPort: 'in' },
    { from: 'spring', fromPort: 'out', to: 'meter', toPort: 'in' },
    // 反馈边：不应让 spring 落在 trail 右边
    { from: 'trail', fromPort: 'out', to: 'spring', toPort: 't' },
  ];
  const depths = composeTopologyDepths(refs, wires);
  assert.equal(depths.get('clock'), 0);
  assert.equal(depths.get('spring'), 1);
  assert.equal(depths.get('trail'), 2);
  assert.equal(depths.get('meter'), 2);
});


test('全景计划增量应用保留旧节点，新增节点按源、核心、舞台分列', () => {
  const existing = { id: 'old', type: 'slider' as const, x: 80, y: 350, h: 250, params: { v: 1 } };
  const plan = buildStarterExperimentForRule(attentionPanorama);
  plan.add_nodes.push({ ref: 'note', type: 'textNote', text: '比较相同输入的两组注意力权重。' });
  const defs: Partial<Record<NodeType, NodeDef>> = {
    ...MOCK_DEFS, textNote: MOCK_DEFS.slider,
    universalStageView: { ...MOCK_DEFS.fieldView!, inputs: [{ id: 'in', label: '帧', kind: 'customFrames' as const }] },
  };
  const applied = applyComposePlan({
    version: 1, title: '已有画布', zoom: 1, nodes: [existing], wires: [], strokes: [],
  }, plan, defs, (node, dir) => node.type === 'aiRuleBlock' ? aiRulePorts(parseAiRulePayload(node.payload)!, dir)
    : (dir === 'in' ? defs[node.type]?.inputs : defs[node.type]?.outputs) ?? [], createNode,
    { forgedPayloads: new Map([['rule', attentionPanorama]]) });
  assert.equal(applied.doc.nodes[0], existing);
  assert.equal(applied.addedWireCount, 4);
  const [, core, scale, mask, heads, stage, note] = applied.doc.nodes;
  assert.equal(note!.x, scale!.x);
  assert.equal(scale!.x, mask!.x);
  assert.equal(mask!.x, heads!.x);
  assert.ok(note!.y < scale!.y && scale!.y < mask!.y && mask!.y < heads!.y);
  assert.ok(core!.x > heads!.x && stage!.x > core!.x);
  assert.ok(stage!.w! >= 520);
  assert.ok(note!.y >= existing.y + existing.h);
});
