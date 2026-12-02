/** ViewAST drag-handle 交互手柄坐标与参数值之间的纯函数映射工具（支持吸附、刻度与边界提示）。 */

export interface DragHandleSpec {
  type: 'drag-handle';
  id: string;
  targetNodeId?: string;
  label?: string;
  x: number;
  y: number;
  xParam?: string;
  yParam?: string;
  snap?: number;
  ticks?: number[];
  color?: string;
  bounds: { xMin: number; xMax: number; yMin: number; yMax: number };
  valueRange: { x?: [number, number]; y?: [number, number] };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function applySnap(value: number, snap?: number, ticks?: number[]): number {
  if (ticks && ticks.length > 0) {
    let closest = value;
    let bestDist = Infinity;
    for (const tick of ticks) {
      const dist = Math.abs(value - tick);
      if (dist < bestDist) {
        bestDist = dist;
        closest = tick;
      }
    }
    if (bestDist <= (snap ? snap * 0.6 : 0.12)) {
      return round4(closest);
    }
  }
  if (typeof snap === 'number' && Number.isFinite(snap) && snap > 0) {
    return round4(Math.round(value / snap) * snap);
  }
  return round4(value);
}

export function extractDragHandles(ast: Record<string, unknown>): DragHandleSpec[] {
  const interactions = ast.interactions;
  if (!Array.isArray(interactions)) return [];
  const handles: DragHandleSpec[] = [];
  for (const item of interactions) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (rec.type !== 'drag-handle' || typeof rec.id !== 'string') continue;
    if (typeof rec.x !== 'number' || typeof rec.y !== 'number') continue;
    const bounds = rec.bounds as Record<string, unknown> | undefined;
    const valueRange = rec.valueRange as Record<string, unknown> | undefined;
    if (!bounds || !valueRange) continue;
    if (
      typeof bounds.xMin !== 'number' ||
      typeof bounds.xMax !== 'number' ||
      typeof bounds.yMin !== 'number' ||
      typeof bounds.yMax !== 'number'
    ) {
      continue;
    }
    const ticks = Array.isArray(rec.ticks)
      ? rec.ticks.filter((t): t is number => typeof t === 'number' && Number.isFinite(t))
      : undefined;
    handles.push({
      type: 'drag-handle',
      id: rec.id,
      targetNodeId: typeof rec.targetNodeId === 'string' ? rec.targetNodeId : undefined,
      label: typeof rec.label === 'string' ? rec.label : undefined,
      x: rec.x,
      y: rec.y,
      xParam: typeof rec.xParam === 'string' ? rec.xParam : undefined,
      yParam: typeof rec.yParam === 'string' ? rec.yParam : undefined,
      snap: typeof rec.snap === 'number' && Number.isFinite(rec.snap) && rec.snap > 0 ? rec.snap : undefined,
      ticks: ticks && ticks.length > 0 ? ticks : undefined,
      color: typeof rec.color === 'string' ? rec.color : undefined,
      bounds: {
        xMin: bounds.xMin,
        xMax: bounds.xMax,
        yMin: bounds.yMin,
        yMax: bounds.yMax,
      },
      valueRange: {
        x: Array.isArray(valueRange.x) && valueRange.x.length === 2 ? [Number(valueRange.x[0]), Number(valueRange.x[1])] : undefined,
        y: Array.isArray(valueRange.y) && valueRange.y.length === 2 ? [Number(valueRange.y[0]), Number(valueRange.y[1])] : undefined,
      },
    });
  }
  return handles;
}

export interface DragMappingResult {
  patch: Record<string, number>;
  clampedX: boolean;
  clampedY: boolean;
}

/**
 * 将 SVG 画布坐标 (x, y) 映射回绑定参数值（支持吸附步进与越界标记）：
 * - x 轴从左到右单调递增（xMin -> valueRange.x[0], xMax -> valueRange.x[1]）；
 * - y 轴符合数学坐标系习惯，从下到上单调递增（yMax -> valueRange.y[0], yMin -> valueRange.y[1]）。
 */
export function mapDragPointWithMeta(handle: DragHandleSpec, x: number, y: number): DragMappingResult {
  const patch: Record<string, number> = {};
  let clampedX = false;
  let clampedY = false;

  if (handle.xParam && handle.valueRange.x && handle.bounds.xMax > handle.bounds.xMin) {
    clampedX = x < handle.bounds.xMin || x > handle.bounds.xMax;
    const cx = clamp(x, handle.bounds.xMin, handle.bounds.xMax);
    const ratioX = (cx - handle.bounds.xMin) / (handle.bounds.xMax - handle.bounds.xMin);
    const [vMin, vMax] = handle.valueRange.x;
    const rawVal = vMin + ratioX * (vMax - vMin);
    patch[handle.xParam] = clamp(applySnap(rawVal, handle.snap, handle.ticks), Math.min(vMin, vMax), Math.max(vMin, vMax));
  }
  if (handle.yParam && handle.valueRange.y && handle.bounds.yMax > handle.bounds.yMin) {
    clampedY = y < handle.bounds.yMin || y > handle.bounds.yMax;
    const cy = clamp(y, handle.bounds.yMin, handle.bounds.yMax);
    const ratioY = (handle.bounds.yMax - cy) / (handle.bounds.yMax - handle.bounds.yMin);
    const [vMin, vMax] = handle.valueRange.y;
    const rawVal = vMin + ratioY * (vMax - vMin);
    patch[handle.yParam] = clamp(applySnap(rawVal, handle.snap, handle.ticks), Math.min(vMin, vMax), Math.max(vMin, vMax));
  }
  return { patch, clampedX, clampedY };
}

export function mapDragPointToParams(handle: DragHandleSpec, x: number, y: number): Record<string, number> {
  return mapDragPointWithMeta(handle, x, y).patch;
}
