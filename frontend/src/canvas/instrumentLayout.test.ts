import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultInstrumentViewMode, filterDisplayViews, instrumentViewItem, isDisplayViewNode, nextInstrumentViewMode,
  planInstrumentStage, visibleInstrumentOutputs, type InstrumentViewItem } from './instrumentLayout.ts';
import type { CanvasNode, Wire } from './types.ts';

const item = (type: CanvasNode['type'], badge: InstrumentViewItem['badge'] = '视图'): InstrumentViewItem =>
  instrumentViewItem({ id: type, type, x: 0, y: 0, params: {} }, {}, { badge });
const weights = item('matrixHeatmapView');
const curve = item('studyCurveView');
const spark = item('spark', '学习');
const svm = { ...item('svmLab', '实验'), id: 'svm' };
const cliff = { ...item('qLearningLab', '实验'), id: 'cliff' };

test('SVM, Q-learning and MLP keep a single main view and ordered diagnostics', () => {
  for (const hero of [svm, cliff]) {
    const views = [weights, hero, curve, { ...curve, id: 'second' }];
    assert.deepEqual(planInstrumentStage(views, { activeId: curve.id }), {
      mode: 'hero-with-minis', primaryId: hero.id, miniIds: [weights.id, curve.id, 'second'],
      showTabs: false, allowCompare: false,
    });
  }
  const trainer = instrumentViewItem({ id: 'trainer', type: 'mlpTrainer', x: 0, y: 0, params: {} },
    { wiredOutputs: new Set(['boundary', 'loss']) }, { badge: '实验' });
  const boundary = item('boundaryView');
  assert.equal(trainer.weight, 'compact');
  assert.deepEqual(planInstrumentStage([boundary, trainer, spark]).miniIds, ['trainer', spark.id]);
});

test('Diffusion and Attention keep tabs and use the selected lightweight view as primary', () => {
  const diffusion = [item('studyCloudPlot'), item('studyVectorPlot'), { ...item('studyCloudPlot'), id: 'reverse' }];
  const attention = [weights, { ...weights, id: 'masked' }, { ...weights, id: 'merged' }, curve];
  for (const views of [diffusion, attention]) {
    const plan = planInstrumentStage(views, { activeId: views[1]!.id });
    assert.equal(plan.mode, 'peer-with-minis');
    assert.equal(plan.primaryId, views[1]!.id);
    assert.deepEqual(plan.miniIds, views.filter(view => view.id !== plan.primaryId).map(view => view.id));
    assert.ok(plan.showTabs && plan.allowCompare);
    assert.equal(planInstrumentStage(views, { activeId: 'missing' }).primaryId, views[0]!.id);
  }
});

test('Process, slide, compact and stage-only modes bypass diagnostic cards', () => {
  for (const options of [{ hasProcess: true }, { slideInstrument: true },
    { displayMode: 'compact' }, { displayMode: 'stage_only' }] as const) {
    const plan = planInstrumentStage([svm, weights, curve], { ...options, activeId: curve.id });
    assert.equal(plan.mode, 'tabs-only');
    assert.equal(plan.primaryId, curve.id);
    assert.deepEqual(plan.miniIds, []);
    assert.equal(plan.allowCompare, 'hasProcess' in options);
  }
});

test('Heavy, single and large collections retain tabs-only behavior', () => {
  const rule = item('aiRuleBlock', '实验');
  for (const views of [[], [svm], [rule, { ...rule, id: 'rule2' }, { ...rule, id: 'rule3' }],
    [svm, item('composite', '实验'), curve], [svm, weights, curve, spark, item('studyStatsView')]]) {
    assert.equal(planInstrumentStage(views).mode, 'tabs-only');
    assert.deepEqual(planInstrumentStage(views).miniIds, []);
  }
});

test('Only outputs wired to visible observers are detached', () => {
  const wires: Wire[] = [
    { id: '1', from: svm.id, fromPort: 'field', to: weights.id },
    { id: '2', from: svm.id, fromPort: 'history', to: curve.id },
    { id: '3', from: svm.id, fromPort: 'data', to: cliff.id },
    { id: '4', from: cliff.id, to: weights.id },
  ];
  assert.deepEqual([...visibleInstrumentOutputs(svm.id, wires, [weights.id])], ['field']);
  assert.deepEqual([...visibleInstrumentOutputs(svm.id, wires, [])], []);
});

test('未显式指定 activeId 时跳过纯源控件，默认聚焦核心仿真/视图', () => {
  const clock = { ...item('ticker', '源'), id: 'clock' };
  const spring = { ...item('springOsc', '源'), id: 'spring' };
  const field = item('fieldView');
  // 画布顺序把时间源排在首位，主焦点跳到核心仿真积木而非纯源时钟
  const views = [clock, spring, field];
  assert.notEqual(planInstrumentStage(views).primaryId, clock.id);
  assert.equal(planInstrumentStage(views).primaryId, spring.id);
  assert.equal(planInstrumentStage(views, { activeId: 'missing' }).primaryId, spring.id);
  // 显式 activeId 优先级最高（无单一 hero 场景）
  assert.equal(planInstrumentStage(views, { activeId: clock.id }).primaryId, clock.id);
});

test('hero 视图优先于核心积木；全是纯源节点时才兜底回退到首个视图', () => {
  const clock = { ...item('ticker', '源'), id: 'clock' };
  const slider = { ...item('slider', '源'), id: 'slider' };
  const stage = { ...item('universalStageView'), weight: 'hero' as const, id: 'stage' };
  assert.equal(planInstrumentStage([clock, slider, stage]).primaryId, stage.id);

  const onlyInputs = [clock, slider];
  assert.equal(planInstrumentStage(onlyInputs).primaryId, clock.id);
  assert.equal(planInstrumentStage([slider, clock]).primaryId, slider.id);
  assert.equal(planInstrumentStage([]).primaryId, '');
});

// ===== 驾驶舱态融合：视图集合筛选 / 默认总览 / 总览↔放大迁移 =====

const badges: Record<string, string> = {
  slider: '源', ticker: '源', clock: '源', delayRegister: '源', number: '源', textNote: '文', latexNote: '文',
  springOsc: '源', trailView: '视图', energyMeter: '视图', universalStageView: '视图', matrixHeatmapView: '视图',
  aiRuleBlock: '实验', composite: '实验', functionSource: '源',
};
const node = (id: string, type: string) => ({ id, type, x: 0, y: 0, params: {} }) as unknown as CanvasNode;
const badgeOf = (type: CanvasNode['type']) => badges[type];

test('未钉选画布自动过滤纯输入/控制源，仅保留展示类积木', () => {
  const canvas = [
    node('clock1', 'ticker'), node('zeta', 'slider'), node('spring', 'springOsc'),
    node('trail', 'trailView'), node('energy', 'energyMeter'), node('stage', 'universalStageView'),
    node('note', 'textNote'), node('fx', 'functionSource'),
  ];
  const views = filterDisplayViews(canvas, badgeOf);
  assert.deepEqual(views.map(({ id }) => id), ['spring', 'trail', 'energy', 'stage']);
  assert.ok(!views.some((view) => view.type === 'slider' || view.type === 'ticker'));
});

test('画布没有任何展示类积木时，兜底回退到全部非便签节点', () => {
  const canvas = [node('a', 'slider'), node('b', 'textNote'), node('c', 'delayRegister')];
  assert.deepEqual(filterDisplayViews(canvas, badgeOf).map(({ id }) => id), ['a', 'c']);
});

test('isDisplayViewNode 覆盖白名单：视图/实验徽标、AI 规则块、复合积木与核心仿真', () => {
  for (const type of ['matrixHeatmapView', 'aiRuleBlock', 'composite', 'springOsc', 'pendulum', 'projectile', 'universalStageView'])
    assert.ok(isDisplayViewNode({ type } as CanvasNode, badgeOf), type);
  for (const type of ['slider', 'ticker', 'clock', 'delayRegister', 'number', 'textNote', 'latexNote'])
    assert.ok(!isDisplayViewNode({ type } as CanvasNode, badgeOf), type);
});

test('多视图默认多图总览；单视图与嵌入式 PPT（slideInstrument/compact/stage_only）保持单图专注', () => {
  assert.equal(defaultInstrumentViewMode({ viewCount: 4 }), 'overview');
  assert.equal(defaultInstrumentViewMode({ viewCount: 2 }), 'overview');
  assert.equal(defaultInstrumentViewMode({ viewCount: 1 }), 'focus');
  assert.equal(defaultInstrumentViewMode({ viewCount: 0 }), 'focus');
  assert.equal(defaultInstrumentViewMode({ viewCount: 4, slideInstrument: true }), 'focus');
  assert.equal(defaultInstrumentViewMode({ viewCount: 4, displayMode: 'compact' }), 'focus');
  assert.equal(defaultInstrumentViewMode({ viewCount: 4, displayMode: 'stage_only' }), 'focus');
  // 驾驶舱态路由偏好透传，但不放宽嵌入式约束
  assert.equal(defaultInstrumentViewMode({ viewCount: 3, preference: 'overview' }), 'overview');
  assert.equal(defaultInstrumentViewMode({ viewCount: 3, displayMode: 'stage_only', preference: 'overview' }), 'focus');
});

test('总览点击放大进入 focus；返回按钮或 Esc 从 focus/compare 回到 overview', () => {
  assert.equal(nextInstrumentViewMode('overview', { type: 'zoom' }, true), 'focus');
  assert.equal(nextInstrumentViewMode('focus', { type: 'return-overview' }, true), 'overview');
  assert.equal(nextInstrumentViewMode('compare', { type: 'escape' }, true), 'overview');
  assert.equal(nextInstrumentViewMode('focus', { type: 'escape' }, true), 'overview');
  assert.equal(nextInstrumentViewMode('overview', { type: 'escape' }, true), 'overview');
  // 单视图 / 嵌入式画布没有总览可用：放大与 Esc 均不改变或回到 focus
  assert.equal(nextInstrumentViewMode('overview', { type: 'zoom' }, false), 'overview');
  assert.equal(nextInstrumentViewMode('focus', { type: 'escape' }, false), 'focus');
  assert.equal(nextInstrumentViewMode('focus', { type: 'return-overview' }, false), 'focus');
  assert.equal(nextInstrumentViewMode('focus', { type: 'select-mode', mode: 'compare' }, true), 'compare');
});
