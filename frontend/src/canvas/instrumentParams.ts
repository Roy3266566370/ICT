/**
 * instrumentParams.ts —— 交互仪器态「精密控制舱」的自动参数发现
 *
 * 迁移自原 CockpitStage：未钉选时自动收集画布上的顶层滑杆、复合积木外露参数与
 * 延迟寄存器初值，跳过已被 doc.panel.exposed_params 覆盖的项，避免重复控件。
 */
import { panelParamRange, simParamMeta } from '../living/sim.ts';
import type { CanvasDoc, CanvasNode, CanvasPanelParam } from './types.ts';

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
