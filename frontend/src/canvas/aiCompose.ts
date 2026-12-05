/**
 * aiCompose.ts —— AI 自动搭积木实验与画布智能连线的纯函数引擎
 *
 * 负责：
 *  1. 从 NODE_DEFS 提炼精简积木目录与端口协议供后端 AI 参考；
 *  2. 汇总当前画布已有节点与连线；
 *  3. 对 AI 返回的编排方案做端口类型兼容性校验、同步环路拦截与拓扑分层自动排布，
 *     保证最终落位到画布上的每一条连线都 100% 合法可运行。
 */
import { nextId } from './math.ts';
import type { NodeDef } from './nodes.tsx';
import type { CanvasDoc, CanvasNode, NodeType, PortSpec, ValueKind, Wire } from './types.ts';
import { aiRulePorts, defaultAiRuleParams, parseAiRulePayload, serializeAiRulePayload,
  type AiRuleBlockPayload, type AiRuleInputPort, type AiRuleOutputPort, type AiRulePreferredView } from './aiRuleBlock.ts';
import { instantiateCustomBlock, type CustomBlockRecord } from './customBlocks.ts';
import { compatiblePorts } from './wireRecommend.ts';

export type AiComposeMode = 'compose' | 'wire_existing';

export interface ComposeCatalogItem {
  type: string;
  title: string;
  badge: string;
  source?: 'builtin' | 'custom';
  summary?: string;
  /** 一句话用途，帮助编排器按机制而非标题相似度选择积木 */
  purpose?: string;
  /** 典型上下游连法提示，降低端口类型错配 */
  typical_wires?: string[];
  parameter_keys?: string[];
  inputs: Array<{ id: string; label: string; kind?: string }>;
  outputs: Array<{ id: string; label: string; kind?: string }>;
}

export interface ComposeExistingNode {
  id: string;
  type: NodeType;
  title: string;
  summary?: string;
  inputs: Array<{ id: string; kind?: string }>;
  outputs: Array<{ id: string; kind?: string }>;
}

export interface ComposeRuleSpec {
  prompt: string;
  title: string;
  summary?: string;
  preferredView: AiRulePreferredView;
  inputs: AiRuleInputPort[];
  outputs: AiRuleOutputPort[];
  controls_hint?: string[];
  preserve_series_input?: string;
}

export interface ComposePlanNode {
  ref: string;
  type: string;
  label?: string;
  params?: Record<string, number>;
  text?: string;
  lane?: number;
  rule_spec?: ComposeRuleSpec;
}

export interface ComposePlanWire {
  from: string;
  fromPort: string;
  to: string;
  toPort: string;
}

export interface AiComposePlan {
  title: string;
  summary: string;
  add_nodes: ComposePlanNode[];
  wires: ComposePlanWire[];
}

export function composeWireKey(wire: ComposePlanWire): string {
  return `${wire.from}|${wire.fromPort}|${wire.to}|${wire.toPort}`;
}

const INTERNAL_TYPES = new Set<NodeType>([
  'portIn', 'portOut', 'composite', 'attentionSim', 'pageLabSim', 'aiRuleBlock',
]);

export function buildCustomCatalogItems(blocks: readonly CustomBlockRecord[], prompt?: string): ComposeCatalogItem[] {
  const words = (text: string) => text.toLowerCase().match(/[a-z][a-z0-9]+|[\u4e00-\u9fff]+/g) ?? [];
  const terms = new Set(words(prompt ?? '').flatMap((word) => /^[a-z]/.test(word) ? [word]
    : Array.from({ length: Math.max(0, word.length - 1) }, (_, index) => word.slice(index, index + 2))));
  const relevance = (block: CustomBlockRecord) => {
    const haystack = (block.title + ' ' + (block.summary ?? '')).toLowerCase();
    return [...terms].filter((term) => haystack.includes(term)).length;
  };
  const items: ComposeCatalogItem[] = [];
  for (const block of [...blocks].sort((a, b) => relevance(b) - relevance(a) || b.createdAt - a.createdAt)) {
    const payload = block.kind === 'aiRule' ? parseAiRulePayload(block.payload) : null;
    if (block.kind === 'aiRule' && !payload) continue;
    const ports = (dir: 'in' | 'out') => block.kind === 'aiRule' ? aiRulePorts(payload, dir)
      : block.sub.ports.filter((port) => port.dir === dir)
        .map(({ id, label, kind }) => ({ id, label, kind }));
    const inputs = [...ports('in')];
    const outputs = [...ports('out')];
    const summary = (block.summary || payload?.summary || '').slice(0, 240);
    items.push({
      type: `custom:${block.id}`, title: block.title, source: 'custom',
      badge: block.kind === 'aiRule' ? '自建规则' : '自建封装',
      summary,
      purpose: summary || `个人积木「${block.title}」`,
      typical_wires: typicalWires(inputs, outputs),
      inputs, outputs,
    });
    if (items.length === 20) break;
  }
  return items;
}

// Keep generic sources and the built-in examples visible when the catalog is capped.
const coreCatalogTypes: NodeType[] = [
  'slider', 'ticker', 'universalStageView', 'functionSource', 'functionPlot', 'derivative', 'integral',
  'springOsc', 'projectile', 'pendulum', 'trailView', 'energyMeter', 'rotor', 'fieldView', 'squareView',
];

const CATALOG_PURPOSE: Partial<Record<NodeType, string>> = {
  slider: '手动标量输入：拖动滑杆实时驱动实验参数',
  ticker: '仿真时钟：按节拍推进时间或迭代状态',
  universalStageView: '通用舞台：接收序列或实验帧并逐帧展示图形、曲线与读数',
  functionSource: '函数源：输出可被采样与求导的 f(x)',
  functionPlot: '函数图像：绘制 f(x) 曲线与关键特征点',
  derivative: '导数：对函数求导并输出导函数曲线',
  integral: '积分：对函数求定积分与累积面积',
  springOsc: '弹簧振子：输出质点位置与速度，可接轨迹仪和能量表',
  projectile: '抛体运动：输出抛物线轨迹与速度分量',
  pendulum: '单摆：输出摆角与角速度',
  trailView: '轨迹仪：绘制运动物体的轨迹',
  energyMeter: '能量表：展示动能、势能与总能量读数',
  rotor: '旋转矩阵器：把标量角度转换为 2×2 旋转矩阵',
  fieldView: '向量场：把矩阵作用可视化为向量场',
  squareView: '单位正方形：展示矩阵变换后的网格形变',
  textNote: '文字便签：在画布上标注实验说明',
  latexNote: '公式卡：用 LaTeX 标注公式与推导',
};

const KIND_WIRING: Record<string, { upstream: string; downstream: string }> = {
  scalar: { upstream: '滑杆或指标读数', downstream: '旋转器、向量场、标量指标或 AI 规则' },
  series: { upstream: 'AI 规则输出或函数采样', downstream: '通用舞台或折线视图' },
  matrix2: { upstream: '旋转器等 2×2 矩阵源', downstream: '向量场或单位正方形' },
  body: { upstream: '弹簧振子、抛体或单摆', downstream: '轨迹仪或能量表' },
  function: { upstream: '函数源', downstream: '函数图像、导数、积分或 AI 规则' },
  customFrames: { upstream: 'AI 规则或实验帧源', downstream: '通用舞台' },
  field2d: { upstream: '二维场源', downstream: '向量场或 AI 规则' },
};

function typicalWires(
  inputs: ComposeCatalogItem['inputs'],
  outputs: ComposeCatalogItem['outputs'],
): string[] {
  const hints: string[] = [];
  for (const port of outputs.slice(0, 2)) {
    const wiring = KIND_WIRING[port.kind ?? ''];
    hints.push(`输出「${port.label}」(${port.kind ?? '任意'}) → ${wiring?.downstream ?? '类型兼容的变换或视图'}`);
  }
  if (!hints.length) {
    for (const port of inputs.slice(0, 2)) {
      const wiring = KIND_WIRING[port.kind ?? ''];
      hints.push(`输入「${port.label}」(${port.kind ?? '任意'}) ← ${wiring?.upstream ?? '类型兼容的数据源'}`);
    }
  }
  return hints;
}

export function buildComposeCatalog(
  defs: Partial<Record<NodeType, NodeDef>>, customBlocks: readonly CustomBlockRecord[] = [],
  expandedPrompt?: string,
): ComposeCatalogItem[] {
  const items: ComposeCatalogItem[] = [];
  const allTypes = Object.keys(defs) as NodeType[];
  const expanded = expandedPrompt !== undefined;
  const smallBlocks = expanded ? allTypes.filter((type) => type.startsWith('study')) : [];
  const expandedTypes: NodeType[] = expanded ? ['matrixHeatmapView', 'tokenSeqSource', ...smallBlocks] : [];
  for (const type of new Set([...coreCatalogTypes, ...expandedTypes, ...allTypes])) {
    const def = defs[type];
    if (!def || INTERNAL_TYPES.has(type)) continue;
    const inputs = (def.inputs ?? []).map((p) => ({
      id: p.id,
      label: p.label,
      ...(p.kind ? { kind: p.kind } : p.accepts?.length ? { kind: p.accepts.join('|') } : {}),
    }));
    const outputs = (def.outputs ?? []).map((p) => ({
      id: p.id,
      label: p.label,
      ...(p.kind ? { kind: p.kind } : {}),
    }));
    // 跳过既无输入也无输出的纯静态注释节点（除非需要便签）
    if (!inputs.length && !outputs.length && type !== 'textNote' && type !== 'latexNote') continue;
    items.push({
      type, title: def.title, badge: def.badge, source: 'builtin',
      purpose: CATALOG_PURPOSE[type] ?? `${def.title}：${def.badge === '视图' ? '可视化视图' : def.badge === '源' ? '数据源' : '计算/变换积木'}`,
      typical_wires: typicalWires(inputs, outputs),
      ...(expanded && smallBlocks.includes(type) ? { parameter_keys: inputs.filter(({ kind }) => kind === 'scalar')
        .map(({ id }) => id) } : {}),
      inputs, outputs,
    });
  }
  const personal = buildCustomCatalogItems(customBlocks, expandedPrompt);
  return expanded ? [...personal, ...items.slice(0, 110)] : [...items.slice(0, 110), ...personal];
}

/** 提取画布已有节点的精简摘要供 AI 智能连线 */
export function summarizeCanvasForCompose(
  doc: CanvasDoc,
  defs: Partial<Record<NodeType, NodeDef>>,
  resolvePorts: (node: CanvasNode, dir: 'in' | 'out') => readonly PortSpec[],
): { existing_nodes: ComposeExistingNode[]; existing_wires: ComposePlanWire[] } {
  const existing_nodes = doc.nodes
    .filter((n) => n.type !== 'portIn' && n.type !== 'portOut')
    .slice(0, 40)
    .map((n) => {
      const rule = n.type === 'aiRuleBlock' ? parseAiRulePayload(n.payload) : null;
      const title = (n.text && !n.text.includes('\n') ? n.text.trim().slice(0, 28) : '') || defs[n.type]?.title || n.type;
      return {
        id: n.id,
        type: n.type,
        title: rule?.title || title,
        ...(rule?.summary ? { summary: rule.summary.slice(0, 120) } : {}),
        inputs: resolvePorts(n, 'in').map((p) => ({ id: p.id, kind: p.kind ?? p.accepts?.join('|') })),
        outputs: resolvePorts(n, 'out').map((p) => ({ id: p.id, ...(p.kind ? { kind: p.kind } : {}) })),
      };
    });
  const existing_wires = doc.wires.slice(0, 60).map((w) => ({
    from: w.from,
    fromPort: w.fromPort ?? 'out',
    to: w.to,
    toPort: w.toPort ?? 'in',
  }));
  return { existing_nodes, existing_wires };
}

function wouldCreateSyncCycle(
  fromId: string,
  toId: string,
  nodesById: Map<string, CanvasNode>,
  wires: readonly Wire[],
): boolean {
  if (fromId === toId) return true;
  if (nodesById.get(fromId)?.type === 'delayRegister' || nodesById.get(toId)?.type === 'delayRegister') {
    return false;
  }
  const pending = [toId];
  const visited = new Set<string>();
  while (pending.length) {
    const id = pending.pop()!;
    if (id === fromId) return true;
    if (visited.has(id)) continue;
    visited.add(id);
    if (nodesById.get(id)?.type === 'delayRegister') continue;
    for (const w of wires) {
      if (w.from === id) pending.push(w.to);
    }
  }
  return false;
}

export interface SkippedComposeWire {
  from: string;
  fromPort: string;
  to: string;
  toPort: string;
  reason: string;
}

export interface ApplyComposeResult {
  doc: CanvasDoc;
  addedNodeIds: string[];
  addedWireCount: number;
  skippedWireCount: number;
  /** 每条被过滤连线的结构化原因，供弹窗展开明细与 AI 修正 */
  skippedWires: SkippedComposeWire[];
}

/**
 * 落盘预估高度：含画布/仿真面板的积木按真实渲染高度留足余量，
 * 避免自动排版时下方卡片压住撑高的舞台卡片。
 */
const COMPOSE_HEIGHT_BY_TYPE: Partial<Record<NodeType, number>> = {
  slider: 150, ticker: 190, delayRegister: 160,
  matrixSource: 200, functionSource: 300, func2dSource: 280, vectorFieldSource: 300,
  springOsc: 360, projectile: 350, pendulum: 350, trailView: 340, energyMeter: 330,
  universalStageView: 380, fieldView: 340, squareView: 320, transformView: 360,
  functionPlot: 360, derivative: 340, integral: 340,
};
const DEFAULT_COMPOSE_HEIGHT = 240;

export function composeNodeHeight(
  node: CanvasNode, defs: Partial<Record<NodeType, NodeDef>> = {},
): number {
  if (node.h && node.h > 0) return node.h;
  if (node.type === 'aiRuleBlock') return 520;
  const explicit = COMPOSE_HEIGHT_BY_TYPE[node.type];
  if (explicit) return explicit;
  const badge = defs[node.type]?.badge;
  return badge === '视图' || badge === '实验' ? 340 : DEFAULT_COMPOSE_HEIGHT;
}

export interface NodeOverlapBox {
  w: number;
  h: number;
}

/** 每条分支在各拓扑列使用相同的纵向起点。 */
export function composeLaneOffsets<T>(
  columns: readonly (readonly T[])[], laneOf: (item: T) => number | undefined,
  heightOf: (item: T) => number, gap: number,
): Map<T, number> {
  const lanes = new Map<number, number>();
  const startOf = new Map<T, number>();
  const records: Array<{ item: T; lane: number; y: number }> = [];
  for (const column of columns) {
    const next = new Map<number, number>();
    for (const item of column) {
      const lane = laneOf(item) ?? 0;
      const y = next.get(lane) ?? 0;
      const bottom = y + heightOf(item) + gap;
      next.set(lane, bottom);
      lanes.set(lane, Math.max(lanes.get(lane) ?? 0, bottom));
      records.push({ item, lane, y });
    }
  }
  let y = 0;
  for (const lane of [...lanes.keys()].sort((a, b) => a - b)) {
    const start = y;
    y += lanes.get(lane)!;
    lanes.set(lane, start);
  }
  for (const record of records) startOf.set(record.item, lanes.get(record.lane)! + record.y);
  return startOf;
}

/**
 * 落盘后按真实 DOM 尺寸做一次轻量不叠压校正：自上而下顺移发生叠压的下层卡片，
 * 保持水平坐标与拓扑列序不变，保证任意两张卡片纵向净距 ≥ minGap。
 * 传入 movable 时只移动指定节点，其余节点仅作为障碍参与避让。
 */
export function resolveNodeOverlaps(
  nodes: readonly CanvasNode[],
  boxes: ReadonlyMap<string, NodeOverlapBox>,
  { minGap = 16, movable }: { minGap?: number; movable?: ReadonlySet<string> } = {},
): CanvasNode[] {
  const ordered = [...nodes].sort((a, b) => a.y - b.y || a.x - b.x);
  const placed: Array<{ x: number; y: number; w: number; h: number }> = [];
  const moved = new Map<string, CanvasNode>();
  for (const node of ordered) {
    const box = boxes.get(node.id);
    const w = box?.w ?? node.w ?? 240;
    const h = box?.h ?? node.h ?? DEFAULT_COMPOSE_HEIGHT;
    let y = node.y;
    if (!movable || movable.has(node.id)) {
      for (let guard = 0; guard <= ordered.length; guard += 1) {
        const hit = placed.find((other) => node.x < other.x + other.w && node.x + w > other.x
          && y < other.y + other.h + minGap && y + h + minGap > other.y);
        if (!hit) break;
        y = hit.y + hit.h + minGap;
      }
    }
    placed.push({ x: node.x, y, w, h });
    if (y !== node.y) moved.set(node.id, { ...node, y });
  }
  return nodes.map((node) => moved.get(node.id) ?? node);
}

/**
 * 按有向边的 longest-path 深度分层（与落盘排版一致），供拓扑缩略图分列使用；
 * 反馈环等无法再加深的边停留在源列，渲染层改走侧弧。
 */
export function composeTopologyDepths(
  refs: Iterable<string>, wires: readonly ComposePlanWire[], minimums?: ReadonlyMap<string, number>,
): Map<string, number> {
  const ids = [...refs];
  const known = new Set(ids);
  const edges = wires.filter((wire) => wire.from !== wire.to && known.has(wire.from) && known.has(wire.to));
  const out = new Map<string, string[]>(ids.map((id) => [id, []]));
  for (const wire of edges) out.get(wire.from)!.push(wire.to);
  // DFS 去环：指向栈上节点的回边不参与分层，避免反馈环把节点推到列尾
  const state = new Map<string, 0 | 1 | 2>();
  const dag = new Map<string, string[]>(ids.map((id) => [id, []]));
  const visit = (id: string): void => {
    state.set(id, 1);
    for (const next of out.get(id) ?? []) {
      if (state.get(next) === 1) continue;
      dag.get(id)!.push(next);
      if (!state.get(next)) visit(next);
    }
    state.set(id, 2);
  };
  for (const id of ids) if (!state.get(id)) visit(id);
  const depth = new Map(ids.map((id) => [id, 0]));
  const settled = new Map<string, number>();
  const longest = (id: string): number => {
    const memo = settled.get(id);
    if (memo !== undefined) return memo;
    let value = minimums?.get(id) ?? 0;
    for (const from of ids) if (dag.get(from)!.includes(id)) value = Math.max(value, longest(from) + 1);
    settled.set(id, value);
    return value;
  };
  for (const id of ids) depth.set(id, longest(id));
  return depth;
}

export function composeLaneDepths(nodes: readonly ComposePlanNode[], wires: readonly ComposePlanWire[]): Map<string, number> {
  const ids = nodes.map(({ ref }) => ref);
  const original = composeTopologyDepths(ids, wires);
  const groups = new Map<string, string[]>();
  const counts = new Map<string, number>();
  for (const { ref, type, lane } of nodes) {
    if (!lane) continue;
    const laneKey = `${lane}:${type}`;
    const index = counts.get(laneKey) ?? 0;
    counts.set(laneKey, index + 1);
    const key = `${type}:${index}`;
    const group = groups.get(key) ?? [];
    group.push(ref);
    groups.set(key, group);
  }
  const minimums = new Map<string, number>();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const latest = Math.max(...group.map((ref) => original.get(ref) ?? 0));
    for (const ref of group) minimums.set(ref, latest);
  }
  return minimums.size ? composeTopologyDepths(ids, wires, minimums) : original;
}

/**
 * 将 AI 返回的编排方案安全应用到当前画布：
 *  - 新节点按拓扑层级自动左→右排布（避开已有节点区域）；
 *  - 每条连线均经过端口存在性、端口类型兼容性与同步环路三重校验；
 *  - 不破坏已有节点与连线，可纳入单步 Undo 历史。
 */
export function applyComposePlan(
  doc: CanvasDoc,
  plan: AiComposePlan,
  defs: Partial<Record<NodeType, NodeDef>>,
  resolvePorts: (node: CanvasNode, dir: 'in' | 'out') => readonly PortSpec[],
  createNode: (type: NodeType, x: number, y: number) => CanvasNode,
  options: { customBlocks?: readonly CustomBlockRecord[]; forgedPayloads?: ReadonlyMap<string, AiRuleBlockPayload> } = {},
): ApplyComposeResult {
  const refToId = new Map<string, string>();
  const addedNodes: CanvasNode[] = [];
  const plannedRefs = new Set(plan.add_nodes.map((spec) => spec.ref));

  // 计算新增节点区域的起始坐标（若画布已有节点，排在最下方留出呼吸间距）
  const baseX = 80;
  const baseY = doc.nodes.length > 0
    ? Math.max(...doc.nodes.map((n) => n.y + composeNodeHeight(n, defs))) + 80
    : 80;

  for (const spec of plan.add_nodes) {
    const type = spec.type as NodeType;
    let node: CanvasNode;
    if (spec.type.startsWith('custom:')) {
      const block = options.customBlocks?.find((item) => item.id === spec.type.slice(7));
      if (!block) continue;
      node = instantiateCustomBlock(block, baseX, baseY);
    } else if (type === 'aiRuleBlock') {
      const payload = options.forgedPayloads?.get(spec.ref);
      if (!payload) continue;
      node = {
        ...createNode(type, baseX, baseY), w: 360, params: defaultAiRuleParams(payload),
        payload: serializeAiRulePayload(payload), text: spec.text ?? payload.defaultText ?? '',
      };
    } else {
      if (!defs[type] || INTERNAL_TYPES.has(type)) continue;
      node = createNode(type, baseX, baseY);
    }
    for (const [key, value] of Object.entries(spec.params ?? {})) {
      if (Number.isFinite(value) && (!spec.type.startsWith('custom:') || Object.hasOwn(node.params, key))) {
        node.params[key] = value;
      }
    }
    if (spec.text !== undefined && (type === 'aiRuleBlock' || spec.text.trim())) {
      node.text = type === 'aiRuleBlock' ? spec.text : spec.text.trim();
    } else if (spec.label && (type === 'slider' || type === 'delayRegister' || type === 'textNote'
      || (spec.lane !== undefined && (type.startsWith('study') || defs[type]?.badge === '视图')))) {
      node.text = spec.label;
    }
    refToId.set(spec.ref, node.id);
    addedNodes.push(node);
  }

  const allNodes = [...doc.nodes, ...addedNodes];
  const nodesById = new Map(allNodes.map((n) => [n.id, n]));
  const nextWires = [...doc.wires];
  let addedWireCount = 0;
  let skippedWireCount = 0;
  const skippedWires: SkippedComposeWire[] = [];
  const skip = (rawWire: ComposePlanWire, reason: string): void => {
    skippedWireCount += 1;
    skippedWires.push({ ...rawWire, reason });
  };
  const kindLabel = (port: PortSpec): string => port.kind ?? port.accepts?.join('|') ?? '任意';

  for (const rawWire of plan.wires) {
    const fromId = refToId.get(rawWire.from) ?? (!plannedRefs.has(rawWire.from) && nodesById.has(rawWire.from) ? rawWire.from : undefined);
    const toId = refToId.get(rawWire.to) ?? (!plannedRefs.has(rawWire.to) && nodesById.has(rawWire.to) ? rawWire.to : undefined);
    if (!fromId || !toId) {
      skip(rawWire, '来源或目标积木不存在（可能因类型校验被过滤）');
      continue;
    }
    if (fromId === toId) {
      skip(rawWire, '不能连接到自身');
      continue;
    }
    const fromNode = nodesById.get(fromId)!;
    const toNode = nodesById.get(toId)!;
    const outPorts = resolvePorts(fromNode, 'out');
    const inPorts = resolvePorts(toNode, 'in');
    const exactFrom = fromNode.type === 'aiRuleBlock' || fromNode.type === 'composite';
    const exactTo = toNode.type === 'aiRuleBlock' || toNode.type === 'composite';
    const outPort = outPorts.find((p) => p.id === rawWire.fromPort) ?? (exactFrom ? undefined : outPorts[0]);
    if (!outPort) {
      skip(rawWire, `来源积木缺少输出端口「${rawWire.fromPort}」`);
      continue;
    }
    const exactIn = inPorts.find((p) => p.id === rawWire.toPort);
    const inPort = exactIn && compatiblePorts(fromNode, outPort.id, outPort.kind, toNode, exactIn)
      ? exactIn
      : exactTo ? undefined : inPorts.find((p) => compatiblePorts(fromNode, outPort.id, outPort.kind, toNode, p));
    if (!inPort) {
      skip(rawWire, exactIn
        ? `端口类型不兼容：${fromNode.type}.${outPort.id}(${kindLabel(outPort)}) → ${toNode.type}.${exactIn.id}(${kindLabel(exactIn)})`
        : `目标积木缺少输入端口「${rawWire.toPort}」或没有类型兼容的输入口`);
      continue;
    }
    // 跳过已存在的相同连线
    if (nextWires.some((w) => w.from === fromId && (w.fromPort ?? 'out') === outPort.id && w.to === toId && (w.toPort ?? 'in') === inPort.id)) {
      continue;
    }
    // 拒绝同步死循环
    if (wouldCreateSyncCycle(fromId, toId, nodesById, nextWires)) {
      skip(rawWire, '会构成同步死循环（如需反馈请经过延迟寄存器）');
      continue;
    }
    // 一个输入口最多接一条线：替换旧线或新增
    const idx = nextWires.findIndex((w) => w.to === toId && (w.toPort ?? 'in') === inPort.id);
    const wire: Wire = { id: nextId('wire'), from: fromId, fromPort: outPort.id, to: toId, toPort: inPort.id };
    if (idx >= 0) nextWires[idx] = wire;
    else nextWires.push(wire);
    addedWireCount += 1;
  }

  // 对本次新增的节点按拓扑层级做从左到右自动排布（源→变换→视图）
  if (addedNodes.length > 0) {
    const addedSet = new Set(addedNodes.map((n) => n.id));
    const layoutNodes = plan.add_nodes.flatMap((node) => {
      const ref = refToId.get(node.ref);
      return ref ? [{ ...node, ref }] : [];
    });
    const mapLanes = plan.add_nodes.some(({ lane }) => lane !== undefined);
    const depth = mapLanes
      ? composeLaneDepths(layoutNodes, nextWires.map(({ from, to, fromPort, toPort }) => ({
        from, to, fromPort: fromPort ?? 'out', toPort: toPort ?? 'in',
      }))) : new Map<string, number>();
    if (!mapLanes) for (let pass = 0; pass < addedNodes.length; pass += 1) {
      for (const w of nextWires) {
        if (addedSet.has(w.from) && addedSet.has(w.to)) {
          const nextDepth = (depth.get(w.from) ?? 0) + 1;
          if (nextDepth > (depth.get(w.to) ?? 0)) depth.set(w.to, nextDepth);
        }
      }
    }
    const columns = new Map<number, CanvasNode[]>();
    for (const n of addedNodes) {
      const col = depth.get(n.id) ?? 0;
      const list = columns.get(col) ?? [];
      list.push(n);
      columns.set(col, list);
    }
    // 紧凑三列：输入参数列 → 计算/仿真核心列 → 图表/指标视图列
    const heightOf = (node: CanvasNode): number => {
      if (mapLanes && !node.h) {
        if (node.type === 'slider') return 112;
        if (node.type.startsWith('study')) return 156;
        if (node.type === 'matrixHeatmapView') return 182;
      }
      return composeNodeHeight(node, defs);
    };
    const widthOf = (node: CanvasNode): number => node.w ?? defs[node.type]?.width ?? (node.type === 'aiRuleBlock' ? 360 : 240);
    const gapX = 56;
    const gapY = 24;
    const ordered = [...columns].sort(([a], [b]) => a - b);
    const lanes = new Map(plan.add_nodes.flatMap((spec) =>
      spec.lane === undefined || !refToId.has(spec.ref) ? [] : [[refToId.get(spec.ref)!, spec.lane] as const]));
    const laneOffsets = lanes.size ? composeLaneOffsets(ordered.map(([, list]) => list),
      (node) => lanes.get(node.id), heightOf, gapY + 8) : undefined;
    const colMetrics = ordered.map(([, list]) => ({
      width: Math.max(...list.map(widthOf)),
      height: list.reduce((sum, node) => sum + heightOf(node), 0) + Math.max(0, list.length - 1) * gapY,
    }));
    const tallest = Math.max(1, ...colMetrics.map((metric) => metric.height));
    let x = baseX;
    ordered.forEach(([, list], index) => {
      const metric = colMetrics[index]!;
      let y = baseY + Math.round((tallest - metric.height) / 2);
      for (const node of list) {
        node.x = x;
        node.y = laneOffsets ? baseY + laneOffsets.get(node)! : y;
        y += heightOf(node) + gapY;
      }
      x += metric.width + gapX;
    });
  }

  const nextTitle = (!doc.nodes.length && (doc.title === '空白画布' || !doc.title.trim()) && plan.title)
    ? plan.title
    : doc.title;

  return {
    doc: { ...doc, title: nextTitle, nodes: allNodes, wires: nextWires },
    addedNodeIds: addedNodes.map((n) => n.id),
    addedWireCount,
    skippedWireCount,
    skippedWires,
  };
}


export function buildStarterExperimentForRule(
  payload: AiRuleBlockPayload, params = defaultAiRuleParams(payload), text = payload.defaultText ?? '',
): AiComposePlan {
  const core = 'rule';
  const add_nodes: ComposePlanNode[] = [{ ref: core, type: 'aiRuleBlock', params, text }];
  const wires: ComposePlanWire[] = [];
  const scalarInputs = aiRulePorts(payload, 'in').filter((port) => port.kind === 'scalar').slice(0, 2);
  scalarInputs.forEach((port, index) => {
    const control = payload.controls.find((item) => item.key === port.id);
    const v = params[port.id] ?? control?.value ?? 0.5;
    const ref = `source${index}`;
    add_nodes.push({
      ref, type: 'slider', label: control?.label ?? port.label,
      params: { v, min: Math.min(control?.min ?? 0, v), max: Math.max(control?.max ?? 1, v), step: control?.step ?? 0.005 },
    });
    wires.push({ from: ref, fromPort: 'out', to: core, toPort: port.id });
  });
  const outputs = payload.outputs?.length ? payload.outputs.slice(0, 2) : aiRulePorts(payload, 'out').slice(0, 1);
  outputs.forEach((port, index) => {
    const ref = `view${index}`;
    add_nodes.push({ ref, type: 'universalStageView' });
    wires.push({ from: core, fromPort: port.id, to: ref, toPort: 'in' });
  });
  return { title: payload.title, summary: payload.summary, add_nodes, wires };
}
