import { NODE_DEFS } from './nodes.tsx';
import { clampCanvasNodeSize, type CanvasDoc } from './types.ts';

/** 递归过滤未知节点类型 + 悬空线（含 composite 子图内部，保留 Composite 2.0 扩展字段） */
export function sanitizeNodes(nodes: CanvasDoc['nodes']): CanvasDoc['nodes'] {
  return nodes.filter((n) => NODE_DEFS[n.type] !== undefined).map((n) => {
    const node = clampCanvasNodeSize(n);
    if (!node.sub) return node;
    const inner = sanitizeNodes(node.sub.nodes);
    const innerIds = new Set(inner.map((x) => x.id));
    const exposedParams = node.sub.exposedParams?.filter((ep) => innerIds.has(ep.nodeId));
    const previewNodeId = node.sub.previewNodeId && innerIds.has(node.sub.previewNodeId) ? node.sub.previewNodeId : undefined;
    return {
      ...node,
      sub: {
        nodes: inner,
        wires: node.sub.wires.filter((w) => innerIds.has(w.from) && innerIds.has(w.to)),
        ports: node.sub.ports.filter((p) => innerIds.has(p.id)),
        ...(exposedParams?.length ? { exposedParams } : {}),
        ...(previewNodeId ? { previewNodeId } : {}),
        ...(node.sub.summary ? { summary: node.sub.summary } : {}),
      },
    };
  });
}

export function sanitizeCanvasDoc(doc: CanvasDoc): CanvasDoc {
  doc.nodes = sanitizeNodes(doc.nodes);
  const ids = new Set(doc.nodes.map((n) => n.id));
  doc.wires = doc.wires.filter((w) => ids.has(w.from) && ids.has(w.to));
  return doc;
}
