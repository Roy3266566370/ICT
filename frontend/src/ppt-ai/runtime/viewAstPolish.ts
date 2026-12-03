/**
 * viewAstPolish.ts —— ViewAST 渲染层兜底引擎（不依赖大模型）。
 *
 * 解决四大常见渲染瑕疵：
 * 1. 统一主题色板 & 低对比度文字自动加深（消灭浅灰隐身文字）；
 * 2. 过滤模型在画布上复刻的原稿标题与正文大段文本；
 * 3. 自动计算全部图元包围盒，超出安全区时等比缩放并居中（同步返回逆变换给拖动手柄）；
 * 4. 所有文字自动加底板描边并执行轻量 2D 碰撞避让，向量标签按象限自动选择朝向。
 */

export const LAB_THEME = {
  bg: '#f8fafc',
  gridMajor: '#cbd5e1',
  gridMinor: '#e2e8f0',
  axis: '#475569',
  primary: '#2563eb',
  primarySoft: '#dbeafe',
  secondary: '#c4622d',
  secondarySoft: '#ffedd5',
  accent: '#0f766e',
  accentSoft: '#ccfbf1',
  danger: '#dc2626',
  dangerSoft: '#fee2e2',
  ink: '#0f172a',
  inkMuted: '#475569',
  surface: '#ffffff',
} as const;

const THEME_PALETTE = [
  LAB_THEME.primary,
  LAB_THEME.secondary,
  LAB_THEME.accent,
  LAB_THEME.danger,
  '#4f46e5',
  '#0284c7',
  '#d97706',
  '#7c3aed',
  LAB_THEME.ink,
  LAB_THEME.inkMuted,
  LAB_THEME.gridMajor,
  LAB_THEME.gridMinor,
];

function parseHexRgb(hex: string): [number, number, number] | null {
  const clean = hex.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(clean)) {
    return [
      parseInt(clean.slice(1, 3), 16),
      parseInt(clean.slice(3, 5), 16),
      parseInt(clean.slice(5, 7), 16),
    ];
  }
  if (/^#[0-9a-fA-F]{3}$/.test(clean)) {
    return [
      parseInt(clean[1]! + clean[1]!, 16),
      parseInt(clean[2]! + clean[2]!, 16),
      parseInt(clean[3]! + clean[3]!, 16),
    ];
  }
  return null;
}

function relativeLuminance([r, g, b]: [number, number, number]): number {
  const toLinear = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

/** 将模型给出的颜色规范并就近映射至主题色板；文字色若对比度过低则自动加深。 */
export function normalizeThemeColor(
  rawColor: unknown,
  fallback: string,
  role: 'text' | 'stroke' | 'fill' = 'stroke',
): string {
  if (typeof rawColor !== 'string' || !rawColor.trim()) return fallback;
  const trimmed = rawColor.trim();
  if (trimmed === 'none' || trimmed === 'transparent') return trimmed;
  const rgb = parseHexRgb(trimmed);
  if (!rgb) return fallback;

  const lum = relativeLuminance(rgb);

  // 浅色画布上，文字若亮度过高（发灰/发白看不清），自动加深到可读的深墨色或主题色
  if (role === 'text') {
    if (lum > 0.48) {
      // 若带明显色相则映到对应深色主题色，否则映射为深灰文字
      const spread = Math.max(...rgb) - Math.min(...rgb);
      if (spread < 24) return LAB_THEME.inkMuted;
      if (rgb[0] >= rgb[1] && rgb[0] >= rgb[2]) return '#9a3412';
      if (rgb[2] >= rgb[0] && rgb[2] >= rgb[1]) return '#1d4ed8';
      return '#0f766e';
    }
    return trimmed;
  }

  // 线条色若在白色画布上近乎不可见且不是浅网格，也适当增强对比度
  if (role === 'stroke' && lum > 0.86) {
    return LAB_THEME.gridMajor;
  }

  // 高饱和度非标准色就近吸附至主题色板（距离阈值内）
  let bestColor = trimmed;
  let bestDist = Infinity;
  for (const candidate of THEME_PALETTE) {
    const cRgb = parseHexRgb(candidate);
    if (!cRgb) continue;
    const dist = Math.hypot(rgb[0] - cRgb[0], rgb[1] - cRgb[1], rgb[2] - cRgb[2]);
    if (dist < bestDist) {
      bestDist = dist;
      bestColor = candidate;
    }
  }
  return bestDist < 55 ? bestColor : trimmed;
}

/** 保证浅色背景上的文字透明度足够清晰。 */
export function normalizeTextOpacity(rawOpacity: unknown): number {
  const v = typeof rawOpacity === 'number' && Number.isFinite(rawOpacity) ? rawOpacity : 1;
  return v < 0.72 ? 0.92 : Math.min(1, v);
}

function normalizeForOverlap(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s·•\-—_:：,，.。;；!！?？()（）【】[\]「」"'`]/g, '');
}

/** 判断某段画布文字是否为模型盲目复刻的原稿标题/正文（不含公式数值读数）。 */
export function isEchoedSourceText(text: string, sourceTexts: readonly string[]): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 5 || sourceTexts.length === 0) return false;
  // 包含等号、数字坐标或明确公式读数的标注一律保留（如 "det A = 1.00", "(1.00, 0.00)", "t = 0.50"）
  if (/[=≈<>±]|^\s*\(?\s*-?\d+(?:\.\d+)?\s*[,，]\s*-?\d+/.test(trimmed)) return false;

  const norm = normalizeForOverlap(trimmed);
  if (norm.length < 4) return false;

  for (const src of sourceTexts) {
    const srcNorm = normalizeForOverlap(src);
    if (srcNorm.length < 4) continue;
    if (srcNorm === norm) return true;
    if (norm.length >= 6 && srcNorm.includes(norm)) return true;
    if (srcNorm.length >= 6 && norm.includes(srcNorm)) return true;
    // 计算字符集双向重合率
    const setA = new Set(norm);
    let hit = 0;
    for (const ch of setA) {
      if (srcNorm.includes(ch)) hit += 1;
    }
    const overlap = hit / Math.max(1, setA.size);
    if (norm.length >= 7 && overlap >= 0.82 && Math.abs(norm.length - srcNorm.length) <= Math.max(8, srcNorm.length * 0.6)) {
      return true;
    }
  }
  return false;
}

export interface BoundingBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function expandBox(box: BoundingBox, x: number, y: number): void {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  if (x < box.minX) box.minX = x;
  if (x > box.maxX) box.maxX = x;
  if (y < box.minY) box.minY = y;
  if (y > box.maxY) box.maxY = y;
}

function numVal(v: unknown, fallback = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

/** 估算混合中英文标签宽度，避免中文字符按 ASCII 系数低估导致画布右缘裁切。 */
export function estimateTextWidth(text: string, fontSize: number): number {
  let width = 0;
  for (const ch of text) {
    width += /[\u2e80-\u9fff\uff00-\uffef]/.test(ch) ? fontSize * 1.05 : fontSize * 0.62;
  }
  return Math.max(18, width);
}

interface AxesDomain {
  box: { x: number; y: number; w: number; h: number };
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
}

function extractSingleAxesDomain(nodes: readonly Record<string, unknown>[]): AxesDomain | null {
  const axesNodes = nodes.filter((n) => n.type === 'axes');
  if (axesNodes.length !== 1) return null;
  const ax = axesNodes[0]!;
  const boxRaw = ax.box && typeof ax.box === 'object' && !Array.isArray(ax.box)
    ? (ax.box as Record<string, unknown>)
    : null;
  if (!boxRaw) return null;
  const bx = numVal(boxRaw.x, NaN);
  const by = numVal(boxRaw.y, NaN);
  const bw = numVal(boxRaw.w, NaN);
  const bh = numVal(boxRaw.h, NaN);
  const xMin = numVal(ax.x_min, NaN);
  const xMax = numVal(ax.x_max, NaN);
  const yMin = numVal(ax.y_min, NaN);
  const yMax = numVal(ax.y_max, NaN);
  if (![bx, by, bw, bh, xMin, xMax, yMin, yMax].every(Number.isFinite)) return null;
  if (bw <= 20 || bh <= 20 || xMax <= xMin || yMax <= yMin) return null;
  return { box: { x: bx, y: by, w: bw, h: bh }, xMin, xMax, yMin, yMax };
}

/**
 * 兜底修正模型混用坐标系的问题：
 * 当画布存在单个 axes 图元，且叠放的 polyline/point/line/text/drag-handle 误填入数据域坐标
 * （例如 x=2400 超出 720px 画布但落入 axes.x_min..x_max 内）时，自动按 axes.box 映射回 SVG 像素坐标并翻转 y 轴。
 */
export function normalizeAxesDataSpace<H extends {
  x: number;
  y: number;
  bounds: { xMin: number; xMax: number; yMin: number; yMax: number };
}>(
  nodes: readonly Record<string, unknown>[],
  handles: readonly H[],
  width: number,
  height: number,
): { nodes: Record<string, unknown>[]; handles: H[]; mapped: boolean } {
  const domain = extractSingleAxesDomain(nodes);
  if (!domain) return { nodes: [...nodes], handles: [...handles], mapped: false };

  const { box, xMin, xMax, yMin, yMax } = domain;
  const xSpan = xMax - xMin;
  const ySpan = yMax - yMin;
  const xTol = Math.max(1e-6, xSpan * 0.05);
  const yTol = Math.max(1e-6, ySpan * 0.05);

  const inDomain = (x: number, y: number) =>
    x >= xMin - xTol && x <= xMax + xTol && y >= yMin - yTol && y <= yMax + yTol;
  const outsideStage = (x: number, y: number) =>
    x < -10 || x > width + 10 || y < -10 || y > height + 10;

  let triggered = false;
  for (const n of nodes) {
    if (n.box) continue;
    const t = typeof n.type === 'string' ? n.type : '';
    if (t === 'point') {
      const x = numVal(n.x, NaN);
      const y = numVal(n.y, NaN);
      if (Number.isFinite(x) && Number.isFinite(y) && outsideStage(x, y) && inDomain(x, y)) {
        triggered = true;
        break;
      }
    } else if (t === 'polyline' || t === 'polygon') {
      const pts = Array.isArray(n.points) ? n.points : [];
      for (const pt of pts) {
        if (Array.isArray(pt) && typeof pt[0] === 'number' && typeof pt[1] === 'number') {
          if (outsideStage(pt[0], pt[1]) && inDomain(pt[0], pt[1])) {
            triggered = true;
            break;
          }
        }
      }
      if (triggered) break;
    } else if (t === 'line') {
      const x1 = numVal(n.x1, NaN), y1 = numVal(n.y1, NaN), x2 = numVal(n.x2, NaN), y2 = numVal(n.y2, NaN);
      if ([x1, y1, x2, y2].every(Number.isFinite) &&
        ((outsideStage(x1, y1) && inDomain(x1, y1)) || (outsideStage(x2, y2) && inDomain(x2, y2)))) {
        triggered = true;
        break;
      }
    }
  }
  if (!triggered && (xMax > width + 10 || yMax > height + 10)) {
    for (const h of handles) {
      if (
        (outsideStage(h.x, h.y) && inDomain(h.x, h.y)) ||
        (Math.abs(h.bounds.xMax - xMax) < xTol && Math.abs(h.bounds.xMin - xMin) < xTol)
      ) {
        triggered = true;
        break;
      }
    }
  }
  if (!triggered) return { nodes: [...nodes], handles: [...handles], mapped: false };

  const mapX = (dx: number) => box.x + ((dx - xMin) / xSpan) * box.w;
  const mapY = (dy: number) => box.y + ((yMax - dy) / ySpan) * box.h;

  // 记录被映射的数据点，用于同步修正紧贴该数据点的文字偏移标注（如 predlabel: x=px+10, y=py-10）
  const mappedPoints: Array<{ rawX: number; rawY: number; px: number; py: number }> = [];
  for (const n of nodes) {
    if (n.type === 'point' && !n.box) {
      const x = numVal(n.x, NaN);
      const y = numVal(n.y, NaN);
      if (Number.isFinite(x) && Number.isFinite(y) && inDomain(x, y)) {
        mappedPoints.push({ rawX: x, rawY: y, px: mapX(x), py: mapY(y) });
      }
    }
  }

  const nextNodes = nodes.map((n) => {
    if (n.box) return n;
    const t = typeof n.type === 'string' ? n.type : '';
    if (t === 'point') {
      const x = numVal(n.x, NaN);
      const y = numVal(n.y, NaN);
      if (Number.isFinite(x) && Number.isFinite(y) && inDomain(x, y)) {
        return { ...n, x: mapX(x), y: mapY(y) };
      }
      return n;
    }
    if (t === 'polyline' || t === 'polygon') {
      const pts = Array.isArray(n.points) ? n.points : [];
      const validPts = pts.filter(
        (pt): pt is [number, number] => Array.isArray(pt) && typeof pt[0] === 'number' && typeof pt[1] === 'number',
      );
      if (validPts.length > 0 && validPts.every(([x, y]) => inDomain(x, y))) {
        return { ...n, points: validPts.map(([x, y]) => [mapX(x), mapY(y)]) };
      }
      return n;
    }
    if (t === 'line') {
      const x1 = numVal(n.x1, NaN), y1 = numVal(n.y1, NaN), x2 = numVal(n.x2, NaN), y2 = numVal(n.y2, NaN);
      if ([x1, y1, x2, y2].every(Number.isFinite) && inDomain(x1, y1) && inDomain(x2, y2)) {
        return { ...n, x1: mapX(x1), y1: mapY(y1), x2: mapX(x2), y2: mapY(y2) };
      }
      return n;
    }
    if (t === 'text') {
      const x = numVal(n.x, NaN);
      const y = numVal(n.y, NaN);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return n;
      for (const pt of mappedPoints) {
        if (Math.abs(x - pt.rawX) <= Math.max(40, xSpan * 0.04) && Math.abs(y - pt.rawY) <= Math.max(40, ySpan * 0.08)) {
          return { ...n, x: pt.px + (x - pt.rawX), y: pt.py + (y - pt.rawY) };
        }
      }
      if (outsideStage(x, y) && inDomain(x, y)) {
        return { ...n, x: mapX(x), y: mapY(y) };
      }
    }
    return n;
  });

  const nextHandles = handles.map((h) => {
    const matchBounds =
      Math.abs(h.bounds.xMax - xMax) < xTol &&
      Math.abs(h.bounds.xMin - xMin) < xTol;
    if (matchBounds || (outsideStage(h.x, h.y) && inDomain(h.x, h.y))) {
      return {
        ...h,
        x: mapX(h.x),
        y: mapY(h.y),
        bounds: {
          xMin: box.x,
          xMax: box.x + box.w,
          yMin: box.y,
          yMax: box.y + box.h,
        },
      };
    }
    return h;
  });

  return { nodes: nextNodes, handles: nextHandles, mapped: true };
}

function walkNodeBounds(
  node: Record<string, unknown>,
  box: BoundingBox,
  offsetX = 0,
  offsetY = 0,
  canvasWidth = 720,
  canvasHeight = 420,
): void {
  const type = typeof node.type === 'string' ? node.type : '';
  if (type === 'group') {
    const gx = offsetX + numVal(node.x);
    const gy = offsetY + numVal(node.y);
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        if (child && typeof child === 'object' && !Array.isArray(child)) {
          walkNodeBounds(child as Record<string, unknown>, box, gx, gy, canvasWidth, canvasHeight);
        }
      }
    }
    return;
  }
  if (type === 'line' || type === 'arrow') {
    expandBox(box, offsetX + numVal(node.x1), offsetY + numVal(node.y1));
    expandBox(box, offsetX + numVal(node.x2), offsetY + numVal(node.y2));
    return;
  }
  if (type === 'rect' || type === 'chart' || type === 'mermaid' || type === 'scene3d') {
    const inset = type === 'rect' ? 0 : type === 'chart' ? 24 : 16;
    const x = offsetX + numVal(node.x, inset);
    const y = offsetY + numVal(node.y, inset);
    const w = Math.max(0, numVal(node.w, type === 'rect' ? 0 : canvasWidth - 2 * inset));
    const h = Math.max(0, numVal(node.h, type === 'rect' ? 0 : canvasHeight - 2 * inset));
    // 忽略铺满全画布的背景底框，防止它掩盖其他越界元素
    if (type === 'rect' && w >= canvasWidth * 0.96 && h >= canvasHeight * 0.96 && x <= 4 && y <= 4) {
      return;
    }
    expandBox(box, x, y);
    expandBox(box, x + w, y + h);
    return;
  }
  if (type === 'circle') {
    const cx = offsetX + numVal(node.cx);
    const cy = offsetY + numVal(node.cy);
    const r = Math.max(0, numVal(node.r));
    expandBox(box, cx - r, cy - r);
    expandBox(box, cx + r, cy + r);
    return;
  }
  if (type === 'point') {
    const x = offsetX + numVal(node.x);
    const y = offsetY + numVal(node.y);
    const r = Math.max(2, numVal(node.r, 4));
    expandBox(box, x - r, y - r);
    expandBox(box, x + r, y + r);
    return;
  }
  if (type === 'polyline' || type === 'polygon') {
    if (Array.isArray(node.points)) {
      for (const pt of node.points) {
        if (Array.isArray(pt) && typeof pt[0] === 'number' && typeof pt[1] === 'number') {
          expandBox(box, offsetX + pt[0], offsetY + pt[1]);
        }
      }
    }
    return;
  }
  if (type === 'curve') {
    if (Array.isArray(node.series)) {
      for (const pt of node.series) {
        if (Array.isArray(pt) && typeof pt[0] === 'number' && typeof pt[1] === 'number') {
          expandBox(box, offsetX + pt[0], offsetY + pt[1]);
        }
      }
    }
    return;
  }
  if (type === 'text') {
    const x = offsetX + numVal(node.x);
    const y = offsetY + numVal(node.y);
    const text = typeof node.text === 'string' ? node.text : '';
    const style = (node.style && typeof node.style === 'object' ? node.style : {}) as Record<string, unknown>;
    const fontSize = numVal(style.fontSize, 13);
    const estWidth = Math.min(340, estimateTextWidth(text, fontSize));
    const anchor = typeof style.textAnchor === 'string' ? style.textAnchor : 'start';
    const left = anchor === 'middle' ? x - estWidth / 2 : anchor === 'end' ? x - estWidth : x;
    expandBox(box, left, y - fontSize);
    expandBox(box, left + estWidth, y + 4);
    return;
  }
  if (HIGH_LEVEL_SELF_LAYOUT_TYPES.has(type)) {
    const placement = node.box && typeof node.box === 'object' && !Array.isArray(node.box)
      ? node.box as Record<string, unknown> : node;
    const x = offsetX + numVal(placement.x, 42);
    const y = offsetY + numVal(placement.y, 36);
    expandBox(box, x, y);
    expandBox(box, x + numVal(placement.w, canvasWidth - 84), y + numVal(placement.h, canvasHeight - 80));
  }
}

export interface ViewportFitTransform {
  scale: number;
  tx: number;
  ty: number;
  applied: boolean;
}

const HIGH_LEVEL_SELF_LAYOUT_TYPES = new Set([
  'axes',
  'vector',
  'function-plot',
  'area-under-curve',
  'transform-grid',
  'unit-shape',
  'scatter',
  'distribution',
  'step-flow',
  'array-viz',
  'graph-viz',
  'force-diagram',
  'circuit',
  'chart',
  'mermaid',
  'scene3d',
]);

/**
 * 计算自动适配画布安全区的等比缩放与居中变换。
 * 缩放紧凑或越界的主图，居中明显偏移的画面。
 */
export function computeAutoFitTransform(
  nodes: readonly Record<string, unknown>[],
  width: number,
  height: number,
  pad = 20,
): ViewportFitTransform {
  const identity = { scale: 1, tx: 0, ty: 0, applied: false };
  const emptyBox = (): BoundingBox => ({ minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity });
  const boxes = nodes.map((node) => {
    const box = emptyBox();
    walkNodeBounds(node, box, 0, 0, width, height);
    return box;
  }).filter((box) => Number.isFinite(box.minX));
  const nearCanvas = boxes.filter((box) =>
    box.maxX >= -width / 2 && box.minX <= width * 1.5 &&
    box.maxY >= -height / 2 && box.minY <= height * 1.5);
  const box = emptyBox();
  for (const item of nearCanvas.length ? nearCanvas : boxes) {
    expandBox(box, item.minX, item.minY);
    expandBox(box, item.maxX, item.maxY);
  }
  if (!Number.isFinite(box.minX)) return identity;

  const outOfBounds =
    box.minX < pad * 0.5 ||
    box.minY < pad * 0.5 ||
    box.maxX > width - pad * 0.5 ||
    box.maxY > height - pad * 0.5;

  const contentW = Math.max(1, box.maxX - box.minX);
  const contentH = Math.max(1, box.maxY - box.minY);
  const small = contentW < width * 0.55 && contentH < height * 0.55;
  const offCenter = Math.abs((box.maxX + box.minX - width) / 2) > width * 0.18 ||
    Math.abs((box.maxY + box.minY - height) / 2) > height * 0.18;
  if (!small && !offCenter && !outOfBounds) return identity;

  const safeW = Math.max(40, width - pad * 2);
  const safeH = Math.max(40, height - pad * 2);
  const scale = Math.min(small ? 2.5 : 1, safeW / contentW, safeH / contentH);
  const scaledW = contentW * scale;
  const scaledH = contentH * scale;
  const tx = (width - scaledW) / 2 - box.minX * scale;
  const ty = (height - scaledH) / 2 - box.minY * scale;

  return { scale, tx, ty, applied: true };
}

export interface PlacedLabelRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 轻量文字碰撞避让器：检查已放置文字矩形，重叠时沿垂直方向顺滑移位。 */
export function resolveTextCollisions(
  items: Array<{ id: string; x: number; y: number; text: string; fontSize: number; anchor: 'start' | 'middle' | 'end' }>,
  width: number,
  height: number,
): Map<string, { x: number; y: number }> {
  const placed: PlacedLabelRect[] = [];
  const adjusted = new Map<string, { x: number; y: number }>();

  const toRect = (x: number, y: number, w: number, h: number, anchor: 'start' | 'middle' | 'end'): PlacedLabelRect => ({
    x: anchor === 'middle' ? x - w / 2 : anchor === 'end' ? x - w : x,
    y: y - h * 0.82,
    w,
    h,
  });

  const overlaps = (a: PlacedLabelRect, b: PlacedLabelRect) =>
    a.x < b.x + b.w + 4 && a.x + a.w + 4 > b.x && a.y < b.y + b.h + 2 && a.y + a.h + 2 > b.y;

  for (const item of items) {
    const estW = estimateTextWidth(item.text, item.fontSize);
    const estH = item.fontSize * 1.25;
    let curX = item.x;
    let curY = item.y;

    // 先把文本钳制到安全区内
    const minY = Math.max(16, estH);
    const maxY = height - 10;
    curY = Math.max(minY, Math.min(maxY, curY));

    let rect = toRect(curX, curY, estW, estH, item.anchor);
    if (rect.x < 10) {
      curX += 10 - rect.x;
      rect = toRect(curX, curY, estW, estH, item.anchor);
    } else if (rect.x + rect.w > width - 14) {
      curX -= rect.x + rect.w - (width - 14);
      rect = toRect(curX, curY, estW, estH, item.anchor);
    }

    // 上下交替探测避让
    const offsets = [0, -16, 16, -32, 32, -48, 48];
    for (const dy of offsets) {
      const candY = Math.max(minY, Math.min(maxY, curY + dy));
      const candRect = toRect(curX, candY, estW, estH, item.anchor);
      if (!placed.some((existing) => overlaps(existing, candRect))) {
        curY = candY;
        rect = candRect;
        break;
      }
    }

    placed.push(rect);
    adjusted.set(item.id, { x: curX, y: curY });
  }

  return adjusted;
}

/** 根据向量方向象限自动决定标签的放置偏移与水平对齐，避免压在箭杆上。 */
export function vectorLabelPlacement(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): { x: number; y: number; textAnchor: 'start' | 'middle' | 'end' } {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy) || 1;
  // 靠近终点偏外侧 14px，按象限选朝向
  const nx = dx / len;
  const ny = dy / len;
  const px = x2 + nx * 12;
  const py = y2 + ny * 12;
  if (Math.abs(dx) < 8) {
    return { x: x2 + 10, y: dy <= 0 ? y2 - 6 : y2 + 14, textAnchor: 'start' };
  }
  return {
    x: px,
    y: dy <= 0 ? py - 4 : py + 12,
    textAnchor: dx >= 0 ? 'start' : 'end',
  };
}
