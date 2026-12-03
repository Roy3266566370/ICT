/**
 * instrumentParams.ts —— 交互仪器态「精密控制舱」的自动参数发现
 *
 * 迁移自原 CockpitStage：未钉选时自动收集画布上的顶层滑杆、复合积木外露参数与
 * 延迟寄存器初值，跳过已被 doc.panel.exposed_params 覆盖的项，避免重复控件。
 */
import { panelParamRange, simParamMeta } from '../living/sim.ts';
import type { AiRuleBlockPayload } from './aiRuleBlock.ts';
import type { CanvasDoc, CanvasNode, CanvasPanelParam, RuleControlSpec } from './types.ts';

export interface DiscoveredNodeParam {
  kind: 'node';
  key: string;
  label: string;
  sourceTitle: string;
  value: number;
  min: number;
  max: number;
  step: number;
  nodeId: string;
  paramKey: string;
}

export interface DiscoveredCompositeParam {
  kind: 'composite';
  key: string;
  label: string;
  sourceTitle: string;
  value: number;
  min: number;
  max: number;
  step: number;
  compId: string;
  sub: NonNullable<CanvasNode['sub']>;
  innerId: string;
  paramKey: string;
}

export type DiscoveredInstrumentParam = DiscoveredNodeParam | DiscoveredCompositeParam;

export function discoverInstrumentParams({ doc, exposed, nodeTitle }: {
  doc: CanvasDoc;
  exposed: readonly CanvasPanelParam[];
  nodeTitle: (node: CanvasNode) => string;
}): DiscoveredInstrumentParam[] {
  const covered = new Set(exposed.map((param) => `${param.node_id}:${param.param_key}`));
  const items: DiscoveredInstrumentParam[] = [];

  for (const node of doc.nodes) {
    if (node.type === 'slider' && !covered.has(`${node.id}:v`)) {
      const current = node.params.v ?? 0;
      const range = panelParamRange(
        { min: node.params.min, max: node.params.max, step: node.params.step }, current);
      items.push({
        kind: 'node',
        key: `${node.id}:v`,
        label: nodeTitle(node),
        sourceTitle: '滑杆源',
        value: current,
        ...range,
        nodeId: node.id,
        paramKey: 'v',
      });
    } else if (node.type === 'delayRegister' && !covered.has(`${node.id}:init`)) {
      const current = node.params.init ?? 0;
      const range = panelParamRange({}, current);
      items.push({
        kind: 'node',
        key: `${node.id}:init`,
        label: `${nodeTitle(node)} · 初值`,
        sourceTitle: '延迟寄存器',
        value: current,
        ...range,
        nodeId: node.id,
        paramKey: 'init',
      });
    }
  }

  for (const node of doc.nodes) {
    const sub = node.type === 'composite' ? node.sub : undefined;
    const exposedList = sub?.exposedParams;
    if (!sub || !exposedList?.length) continue;
    for (const ep of exposedList) {
      const key = `${node.id}:${ep.nodeId}:${ep.paramKey}`;
      if (covered.has(key) || covered.has(`${node.id}:${ep.paramKey}`)) continue;
      const inner = sub.nodes.find((item) => item.id === ep.nodeId);
      if (!inner) continue;
      const current = inner.params[ep.paramKey] ?? ep.min ?? 0;
      const range = panelParamRange(ep, current);
      const label = ep.label || simParamMeta(inner, ep.paramKey).label || ep.paramKey;
      items.push({
        kind: 'composite',
        key,
        label,
        sourceTitle: `${nodeTitle(node)}（封装模块）`,
        value: current,
        ...range,
        compId: node.id,
        sub,
        innerId: ep.nodeId,
        paramKey: ep.paramKey,
      });
    }
  }
  return items;
}

/** 归一化参数显示名：剥离括号单位、尾部「滑杆/滑块」与标点空白，便于识别同名上游滑杆。 */
function normalizeParamLabel(raw: string): string {
  return raw
    .replace(/[（(][^）)]*[）)]/g, ' ')
    .replace(/(滑杆|滑块)\s*$/g, '')
    .replace(/[\s·•:：\-_/]+/g, '')
    .trim()
    .toLowerCase();
}

function labelsMatch(upstream: string, control: string): boolean {
  const a = normalizeParamLabel(upstream);
  const b = normalizeParamLabel(control);
  if (!a || !b) return false;
  if (a === b) return true;
  // 兼容「阻尼系数」与「阻尼系数 c (N·s/m)」、「初始振幅」与「初始振幅 A (m)」这类单变量尾标
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short.length >= 2 && long.startsWith(short)) {
    const rest = long.slice(short.length);
    if (/^[a-z0-9α-ω]+$/i.test(rest) && rest.length <= 4) return true;
  }
  return false;
}

/**
 * 判断某条 AI 规则块的内部控件是否已由上游直接接入的顶层 slider 驱动。
 * 用于控制舱去重：上游滑杆已呈现在「画布参数（自动发现）」或「外露参数」时，
 * 隐藏规则块自身会被上游覆盖的重复滑杆。
 */
export function isRuleControlDrivenByUpstreamSlider({ doc, ruleNode, payload, control, nodeTitle }: {
  doc: CanvasDoc;
  ruleNode: CanvasNode;
  payload: Pick<AiRuleBlockPayload, 'inputs'>;
  control: Pick<RuleControlSpec, 'key' | 'label'>;
  nodeTitle: (node: CanvasNode) => string;
}): boolean {
  const byId = new Map(doc.nodes.map((node) => [node.id, node]));
  const ctrlKey = control.key.trim().toLowerCase();
  for (const wire of doc.wires) {
    if (wire.to !== ruleNode.id) continue;
    const source = byId.get(wire.from);
    if (!source || source.type !== 'slider') continue;
    const toPort = (wire.toPort ?? 'in').trim();
    if (toPort.toLowerCase() === ctrlKey) return true;
    const portSpec = payload.inputs?.find((input) => input.id === toPort);
    if (portSpec?.label && labelsMatch(portSpec.label, control.label)) return true;
    if (labelsMatch(nodeTitle(source), control.label)) return true;
  }
  return false;
}
