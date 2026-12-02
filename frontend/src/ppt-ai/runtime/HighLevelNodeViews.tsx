/**
 * HighLevelNodeViews.tsx —— ViewAST 数学层与教学层专业高层图元渲染器。
 *
 * 所有高层图元均由前端渲染器保证布局安全区、统一色板、等宽数字、标签底板与清晰对比度；
 * 模型或配方只需给出数学/教学语义数据，无需手算像素网格与箭头坐标。
 */

import { LAB_THEME, normalizeThemeColor, vectorLabelPlacement } from './viewAstPolish';

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface CoordSpace {
  box: Box;
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
  toX: (vx: number) => number;
  toY: (vy: number) => number;
}

function num(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function getBox(node: Record<string, unknown>, canvasWidth: number, canvasHeight: number, defaultPad = 42): Box {
  const raw = node.box;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    return {
      x: num(rec.x, defaultPad),
      y: num(rec.y, defaultPad),
      w: Math.max(80, num(rec.w, canvasWidth - defaultPad * 2)),
      h: Math.max(80, num(rec.h, canvasHeight - defaultPad * 2)),
    };
  }
  if (typeof node.x === 'number' && typeof node.y === 'number' && typeof node.w === 'number' && typeof node.h === 'number') {
    return {
      x: node.x,
      y: node.y,
      w: Math.max(80, node.w),
      h: Math.max(80, node.h),
    };
  }
  return {
    x: defaultPad,
    y: defaultPad - 6,
    w: Math.max(120, canvasWidth - defaultPad * 2),
    h: Math.max(120, canvasHeight - defaultPad * 2 + 4),
  };
}

function makeCoordSpace(node: Record<string, unknown>, canvasWidth: number, canvasHeight: number): CoordSpace {
  const box = getBox(node, canvasWidth, canvasHeight);
  const xMin = num(node.x_min, -4);
  const xMax = num(node.x_max, 4);
  const yMin = num(node.y_min, -3);
  const yMax = num(node.y_max, 3);
  const spanX = Math.max(1e-6, xMax - xMin);
  const spanY = Math.max(1e-6, yMax - yMin);
  return {
    box,
    xMin,
    xMax,
    yMin,
    yMax,
    toX: (vx: number) => box.x + ((vx - xMin) / spanX) * box.w,
    toY: (vy: number) => box.y + box.h - ((vy - yMin) / spanY) * box.h,
  };
}

function niceStep(span: number, targetTicks = 6): number {
  const raw = Math.max(1e-6, span / Math.max(2, targetTicks));
  const pow = Math.pow(10, Math.floor(Math.log10(raw)));
  const norm = raw / pow;
  const mult = norm <= 1.5 ? 1 : norm <= 3.5 ? 2 : norm <= 7.5 ? 5 : 10;
  return mult * pow;
}

function generateTicks(minVal: number, maxVal: number, target = 6): number[] {
  const step = niceStep(maxVal - minVal, target);
  const start = Math.ceil(minVal / step - 1e-9) * step;
  const ticks: number[] = [];
  for (let v = start; v <= maxVal + 1e-9 && ticks.length < 24; v += step) {
    const clean = Math.abs(v) < 1e-9 ? 0 : Number(v.toFixed(4));
    ticks.push(clean);
  }
  return ticks;
}

function parseMatrix2x2(raw: unknown): [number, number, number, number] {
  if (Array.isArray(raw) && raw.length === 2 && Array.isArray(raw[0]) && Array.isArray(raw[1])) {
    return [num(raw[0][0], 1), num(raw[0][1], 0), num(raw[1][0], 0), num(raw[1][1], 1)];
  }
  if (Array.isArray(raw) && raw.length === 4) {
    return [num(raw[0], 1), num(raw[1], 0), num(raw[2], 0), num(raw[3], 1)];
  }
  return [1, 0, 0, 1];
}

function LabelHalo({
  x,
  y,
  text,
  fill = LAB_THEME.ink,
  fontSize = 12,
  fontWeight = 600,
  textAnchor = 'start',
}: {
  x: number;
  y: number;
  text: string;
  fill?: string;
  fontSize?: number;
  fontWeight?: number;
  textAnchor?: 'start' | 'middle' | 'end';
}) {
  return (
    <text
      x={x}
      y={y}
      fill={fill}
      fontSize={fontSize}
      fontWeight={fontWeight}
      textAnchor={textAnchor}
      stroke={LAB_THEME.bg}
      strokeWidth={3.5}
      strokeLinejoin="round"
      paintOrder="stroke"
      style={{ fontVariantNumeric: 'tabular-nums' }}
    >
      {text}
    </text>
  );
}

/** 1. 升级版数学坐标系（自适应网格、刻度、零轴箭头） */
export function MathAxesView({
  node,
  canvasWidth,
  canvasHeight,
}: {
  node: Record<string, unknown>;
  canvasWidth: number;
  canvasHeight: number;
}) {
  const space = makeCoordSpace(node, canvasWidth, canvasHeight);
  const { box, xMin, xMax, yMin, yMax, toX, toY } = space;
  const xTicks = generateTicks(xMin, xMax, 7);
  const yTicks = generateTicks(yMin, yMax, 5);
  const showGrid = node.grid !== false;
  const xLabel = str(node.x_label, 'x');
  const yLabel = str(node.y_label, 'y');
  const axisX = yMin <= 0 && yMax >= 0 ? toY(0) : box.y + box.h;
  const axisY = xMin <= 0 && xMax >= 0 ? toX(0) : box.x;
  const clipId = `axes-clip-${str(node.id, 'ax')}`;
  const arrowId = `axes-arrow-${str(node.id, 'ax')}`;

  return (
    <g>
      <defs>
        <clipPath id={clipId}>
          <rect x={box.x} y={box.y} width={box.w} height={box.h} rx={6} />
        </clipPath>
        <marker id={arrowId} viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5" markerHeight="5" orient="auto">
          <path d="M0 1L10 5L0 9Z" fill={LAB_THEME.axis} />
        </marker>
      </defs>
      <rect x={box.x} y={box.y} width={box.w} height={box.h} rx={8} fill={LAB_THEME.surface} stroke="#e2e8f0" strokeWidth={1} />
      {showGrid && (
        <g clipPath={`url(#${clipId})`}>
          {xTicks.map((t) => (
            <line key={`gx-${t}`} x1={toX(t)} y1={box.y} x2={toX(t)} y2={box.y + box.h} stroke={LAB_THEME.gridMinor} strokeWidth={1} />
          ))}
          {yTicks.map((t) => (
            <line key={`gy-${t}`} x1={box.x} y1={toY(t)} x2={box.x + box.w} y2={toY(t)} stroke={LAB_THEME.gridMinor} strokeWidth={1} />
          ))}
        </g>
      )}
      <line x1={box.x} y1={axisX} x2={box.x + box.w} y2={axisX} stroke={LAB_THEME.axis} strokeWidth={1.4} markerEnd={`url(#${arrowId})`} />
      <line x1={axisY} y1={box.y + box.h} x2={axisY} y2={box.y} stroke={LAB_THEME.axis} strokeWidth={1.4} markerEnd={`url(#${arrowId})`} />
      {xTicks.map((t) => {
        if (t === 0 && xMin < 0 && xMax > 0 && yMin < 0 && yMax > 0) return null;
        const px = toX(t);
        return (
          <g key={`tx-${t}`}>
            <line x1={px} y1={axisX - 3} x2={px} y2={axisX + 3} stroke={LAB_THEME.axis} strokeWidth={1} />
            <text x={px} y={Math.min(box.y + box.h + 14, axisX + 14)} textAnchor="middle" fontSize={10} fill={LAB_THEME.inkMuted} style={{ fontVariantNumeric: 'tabular-nums' }}>
              {t}
            </text>
          </g>
        );
      })}
      {yTicks.map((t) => {
        if (t === 0 && xMin < 0 && xMax > 0 && yMin < 0 && yMax > 0) return null;
        const py = toY(t);
        return (
          <g key={`ty-${t}`}>
            <line x1={axisY - 3} y1={py} x2={axisY + 3} y2={py} stroke={LAB_THEME.axis} strokeWidth={1} />
            <text x={Math.max(box.x - 6, axisY - 6)} y={py + 3} textAnchor="end" fontSize={10} fill={LAB_THEME.inkMuted} style={{ fontVariantNumeric: 'tabular-nums' }}>
              {t}
            </text>
          </g>
        );
      })}
      <LabelHalo x={box.x + box.w - 4} y={axisX - 8} text={xLabel} fill={LAB_THEME.inkMuted} fontSize={11} textAnchor="end" />
      <LabelHalo x={axisY + 8} y={box.y + 12} text={yLabel} fill={LAB_THEME.inkMuted} fontSize={11} textAnchor="start" />
    </g>
  );
}

/** 2. 线性变换变形网格（transform-grid） */
export function TransformGridView({
  node,
  canvasWidth,
  canvasHeight,
}: {
  node: Record<string, unknown>;
  canvasWidth: number;
  canvasHeight: number;
}) {
  const space = makeCoordSpace(node, canvasWidth, canvasHeight);
  const { box, toX, toY } = space;
  const [a, b, c, d] = parseMatrix2x2(node.matrix);
  const det = a * d - b * c;
  const singular = Math.abs(det) < 0.05;
  const range = Math.max(2, Math.min(8, Math.round(num(node.grid_range, 4))));
  const clipId = `tgrid-clip-${str(node.id, 'tg')}`;
  const showBase = node.show_base !== false;

  const transformPt = (x: number, y: number): [number, number] => [toX(a * x + b * y), toY(c * x + d * y)];

  const lines: JSX.Element[] = [];
  for (let i = -range; i <= range; i += 1) {
    const isAxis = i === 0;
    const [x1, y1] = transformPt(i, -range);
    const [x2, y2] = transformPt(i, range);
    lines.push(
      <line
        key={`v-${i}`}
        x1={x1}
        y1={y1}
        x2={x2}
        y2={y2}
        stroke={singular ? '#ef4444' : isAxis ? LAB_THEME.primary : '#93c5fd'}
        strokeWidth={isAxis ? 1.8 : 1.05}
        opacity={isAxis ? 0.85 : 0.65}
      />,
    );
    const [hx1, hy1] = transformPt(-range, i);
    const [hx2, hy2] = transformPt(range, i);
    lines.push(
      <line
        key={`h-${i}`}
        x1={hx1}
        y1={hy1}
        x2={hx2}
        y2={hy2}
        stroke={singular ? '#f97316' : isAxis ? LAB_THEME.secondary : '#fdba74'}
        strokeWidth={isAxis ? 1.8 : 1.05}
        opacity={isAxis ? 0.85 : 0.65}
      />,
    );
  }

  return (
    <g>
      <defs>
        <clipPath id={clipId}>
          <rect x={box.x} y={box.y} width={box.w} height={box.h} rx={6} />
        </clipPath>
      </defs>
      <g clipPath={`url(#${clipId})`}>
        {showBase &&
          Array.from({ length: range * 2 + 1 }, (_, idx) => idx - range).map((i) => (
            <g key={`base-${i}`} opacity={0.45}>
              <line x1={toX(i)} y1={box.y} x2={toX(i)} y2={box.y + box.h} stroke={LAB_THEME.gridMajor} strokeDasharray="3 3" strokeWidth={0.8} />
              <line x1={box.x} y1={toY(i)} x2={box.x + box.w} y2={toY(i)} stroke={LAB_THEME.gridMajor} strokeDasharray="3 3" strokeWidth={0.8} />
            </g>
          ))}
        {lines}
      </g>
      {singular && (
        <g>
          <rect x={box.x + 10} y={box.y + 10} width={164} height={24} rx={6} fill={LAB_THEME.dangerSoft} stroke="#fca5a5" strokeWidth={1} />
          <text x={box.x + 92} y={box.y + 26} textAnchor="middle" fontSize={11.5} fontWeight={700} fill={LAB_THEME.danger}>
            det ≈ 0 · 空间压扁（不可逆）
          </text>
        </g>
      )}
    </g>
  );
}

/** 3. 变换后的单位正方形/单位圆（unit-shape），随 det 变色 */
export function UnitShapeView({
  node,
  canvasWidth,
  canvasHeight,
}: {
  node: Record<string, unknown>;
  canvasWidth: number;
  canvasHeight: number;
}) {
  const space = makeCoordSpace(node, canvasWidth, canvasHeight);
  const { toX, toY } = space;
  const [a, b, c, d] = parseMatrix2x2(node.matrix);
  const det = a * d - b * c;
  const shape = str(node.shape, 'square');
  const singular = Math.abs(det) < 0.05;
  const fill = singular ? LAB_THEME.danger : det >= 0 ? LAB_THEME.primary : LAB_THEME.secondary;
  const stroke = singular ? '#991b1b' : det >= 0 ? '#1d4ed8' : '#9a3412';

  if (shape === 'circle') {
    const pts: string[] = [];
    const steps = 48;
    for (let i = 0; i <= steps; i += 1) {
      const ang = (i / steps) * Math.PI * 2;
      const ux = Math.cos(ang);
      const uy = Math.sin(ang);
      const px = toX(a * ux + b * uy);
      const py = toY(c * ux + d * uy);
      pts.push(`${i === 0 ? 'M' : 'L'}${px.toFixed(2)},${py.toFixed(2)}`);
    }
    return (
      <g>
        <path d={`${pts.join(' ')} Z`} fill={fill} fillOpacity={0.22} stroke={stroke} strokeWidth={2} />
      </g>
    );
  }

  const p0 = [toX(0), toY(0)];
  const p1 = [toX(a), toY(c)];
  const p2 = [toX(a + b), toY(c + d)];
  const p3 = [toX(b), toY(d)];
  const poly = [p0, p1, p2, p3].map(([x, y]) => `${x!.toFixed(2)},${y!.toFixed(2)}`).join(' ');
  const cx = (p0[0]! + p2[0]!) / 2;
  const cy = (p0[1]! + p2[1]!) / 2;
  const showArea = node.show_area !== false;

  return (
    <g>
      <polygon points={poly} fill={fill} fillOpacity={singular ? 0.35 : 0.24} stroke={stroke} strokeWidth={1.8} />
      {showArea && !singular && (
        <LabelHalo
          x={cx}
          y={cy + 4}
          text={`面积 ${Math.abs(det).toFixed(2)}${det < 0 ? ' (翻转)' : ''}`}
          fill={stroke}
          fontSize={11}
          fontWeight={700}
          textAnchor="middle"
        />
      )}
    </g>
  );
}

/** 4. 数学坐标系向量（vector） */
export function MathVectorView({
  node,
  canvasWidth,
  canvasHeight,
}: {
  node: Record<string, unknown>;
  canvasWidth: number;
  canvasHeight: number;
}) {
  const space = makeCoordSpace(node, canvasWidth, canvasHeight);
  const from = Array.isArray(node.from) ? node.from : [0, 0];
  const to = Array.isArray(node.to) ? node.to : [1, 0];
  const x1 = space.toX(num(from[0], 0));
  const y1 = space.toY(num(from[1], 0));
  const x2 = space.toX(num(to[0], 1));
  const y2 = space.toY(num(to[1], 0));
  const style = (node.style && typeof node.style === 'object' ? node.style : {}) as Record<string, unknown>;
  const color = normalizeThemeColor(style.stroke ?? node.color, LAB_THEME.primary, 'stroke');
  const width = num(style.strokeWidth, 2.6);
  const dashed = Boolean(node.dashed) || Array.isArray(style.dash);
  const markerId = `mvec-${str(node.id, 'v')}`;
  const label = str(node.label);
  const place = vectorLabelPlacement(x1, y1, x2, y2);

  return (
    <g>
      <defs>
        <marker id={markerId} viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="5.5" markerHeight="5.5" orient="auto">
          <path d="M0 1L10 5L0 9Z" fill={color} />
        </marker>
      </defs>
      <line
        x1={x1}
        y1={y1}
        x2={x2}
        y2={y2}
        stroke={color}
        strokeWidth={width}
        strokeDasharray={dashed ? '5 4' : undefined}
        markerEnd={`url(#${markerId})`}
      />
      {label && (
        <LabelHalo
          x={Math.max(16, Math.min(canvasWidth - 16, place.x))}
          y={Math.max(18, Math.min(canvasHeight - 10, place.y))}
          text={label}
          fill={color}
          fontSize={12}
          fontWeight={700}
          textAnchor={place.textAnchor}
        />
      )}
    </g>
  );
}

/** 5. 函数曲线图元（function-plot） */
export function FunctionPlotView({
  node,
  canvasWidth,
  canvasHeight,
}: {
  node: Record<string, unknown>;
  canvasWidth: number;
  canvasHeight: number;
}) {
  const space = makeCoordSpace(node, canvasWidth, canvasHeight);
  const rawPoints = Array.isArray(node.points) ? node.points : [];
  const style = (node.style && typeof node.style === 'object' ? node.style : {}) as Record<string, unknown>;
  const color = normalizeThemeColor(style.stroke ?? node.color, LAB_THEME.primary, 'stroke');
  const strokeWidth = num(style.strokeWidth, 2.5);
  const clipId = `fplot-clip-${str(node.id, 'fp')}`;

  const d = rawPoints
    .filter((pt): pt is number[] => Array.isArray(pt) && typeof pt[0] === 'number' && typeof pt[1] === 'number')
    .map((pt, idx) => `${idx === 0 ? 'M' : 'L'}${space.toX(pt[0]!).toFixed(2)},${space.toY(pt[1]!).toFixed(2)}`)
    .join(' ');
  const label = str(node.label);

  return (
    <g>
      <defs>
        <clipPath id={clipId}>
          <rect x={space.box.x} y={space.box.y} width={space.box.w} height={space.box.h} />
        </clipPath>
      </defs>
      {d && <path d={d} fill="none" stroke={color} strokeWidth={strokeWidth} strokeLinejoin="round" clipPath={`url(#${clipId})`} />}
      {label && <LabelHalo x={space.box.x + space.box.w - 10} y={space.box.y + 18} text={label} fill={color} fontSize={12} textAnchor="end" />}
    </g>
  );
}

/** 6. 曲边积分阴影（area-under-curve） */
export function AreaUnderCurveView({
  node,
  canvasWidth,
  canvasHeight,
}: {
  node: Record<string, unknown>;
  canvasWidth: number;
  canvasHeight: number;
}) {
  const space = makeCoordSpace(node, canvasWidth, canvasHeight);
  const rawPoints = Array.isArray(node.points) ? node.points : [];
  const valid = rawPoints.filter(
    (pt): pt is number[] => Array.isArray(pt) && typeof pt[0] === 'number' && typeof pt[1] === 'number',
  );
  if (valid.length < 2) return null;
  const style = (node.style && typeof node.style === 'object' ? node.style : {}) as Record<string, unknown>;
  const fill = normalizeThemeColor(style.fill ?? node.color, LAB_THEME.accent, 'fill');
  const baseY = space.toY(num(node.baseline, 0));
  const first = valid[0]!;
  const last = valid[valid.length - 1]!;
  const poly = [
    `M${space.toX(first[0]!).toFixed(2)},${baseY.toFixed(2)}`,
    ...valid.map((pt) => `L${space.toX(pt[0]!).toFixed(2)},${space.toY(pt[1]!).toFixed(2)}`),
    `L${space.toX(last[0]!).toFixed(2)},${baseY.toFixed(2)} Z`,
  ].join(' ');
  const label = str(node.label);

  return (
    <g>
      <path d={poly} fill={fill} fillOpacity={0.26} stroke={fill} strokeWidth={1.2} />
      {label && (
        <LabelHalo
          x={(space.toX(first[0]!) + space.toX(last[0]!)) / 2}
          y={Math.max(space.box.y + 20, baseY - 14)}
          text={label}
          fill={fill}
          fontSize={12}
          textAnchor="middle"
        />
      )}
    </g>
  );
}

/** 7. 散点图元（scatter） */
export function MathScatterView({
  node,
  canvasWidth,
  canvasHeight,
}: {
  node: Record<string, unknown>;
  canvasWidth: number;
  canvasHeight: number;
}) {
  const space = makeCoordSpace(node, canvasWidth, canvasHeight);
  const points = Array.isArray(node.points) ? node.points : [];
  const color = normalizeThemeColor(node.color, LAB_THEME.primary, 'fill');
  const fit = Array.isArray(node.fitLine) && node.fitLine.length === 2 ? node.fitLine : null;

  return (
    <g>
      {fit && Array.isArray(fit[0]) && Array.isArray(fit[1]) && (
        <line
          x1={space.toX(num(fit[0][0]))}
          y1={space.toY(num(fit[0][1]))}
          x2={space.toX(num(fit[1][0]))}
          y2={space.toY(num(fit[1][1]))}
          stroke={LAB_THEME.secondary}
          strokeWidth={2}
          strokeDasharray="6 4"
        />
      )}
      {points.slice(0, 300).map((pt, idx) => {
        if (!Array.isArray(pt) || typeof pt[0] !== 'number' || typeof pt[1] !== 'number') return null;
        return (
          <circle
            key={idx}
            cx={space.toX(pt[0])}
            cy={space.toY(pt[1])}
            r={num(node.r, 4)}
            fill={color}
            fillOpacity={0.85}
            stroke="#ffffff"
            strokeWidth={1.2}
          />
        );
      })}
    </g>
  );
}

/** 8. 概率分布图元（distribution） */
export function DistributionView({
  node,
  canvasWidth,
  canvasHeight,
}: {
  node: Record<string, unknown>;
  canvasWidth: number;
  canvasHeight: number;
}) {
  const space = makeCoordSpace(node, canvasWidth, canvasHeight);
  const points = Array.isArray(node.points)
    ? node.points.filter((pt): pt is number[] => Array.isArray(pt) && typeof pt[0] === 'number' && typeof pt[1] === 'number')
    : [];
  const color = normalizeThemeColor(node.color, LAB_THEME.primary, 'stroke');
  const shadeRange = Array.isArray(node.shade) && node.shade.length === 2 ? [num(node.shade[0]), num(node.shade[1])] : null;
  const meanVal = typeof node.mean === 'number' && Number.isFinite(node.mean) ? node.mean : null;
  const baseY = space.toY(0);

  const curveD = points
    .map((pt, idx) => `${idx === 0 ? 'M' : 'L'}${space.toX(pt[0]!).toFixed(2)},${space.toY(pt[1]!).toFixed(2)}`)
    .join(' ');

  let shadeD = '';
  if (shadeRange && points.length >= 2) {
    const [lo, hi] = [Math.min(shadeRange[0]!, shadeRange[1]!), Math.max(shadeRange[0]!, shadeRange[1]!)];
    const sub = points.filter((pt) => pt[0]! >= lo && pt[0]! <= hi);
    if (sub.length >= 2) {
      shadeD = [
        `M${space.toX(sub[0]![0]!).toFixed(2)},${baseY.toFixed(2)}`,
        ...sub.map((pt) => `L${space.toX(pt[0]!).toFixed(2)},${space.toY(pt[1]!).toFixed(2)}`),
        `L${space.toX(sub[sub.length - 1]![0]!).toFixed(2)},${baseY.toFixed(2)} Z`,
      ].join(' ');
    }
  }

  return (
    <g>
      {shadeD && <path d={shadeD} fill={LAB_THEME.accent} fillOpacity={0.28} />}
      {curveD && <path d={curveD} fill="none" stroke={color} strokeWidth={2.6} />}
      {meanVal !== null && (
        <g>
          <line x1={space.toX(meanVal)} y1={space.box.y + 8} x2={space.toX(meanVal)} y2={baseY} stroke={LAB_THEME.secondary} strokeWidth={1.6} strokeDasharray="5 4" />
          <LabelHalo x={space.toX(meanVal)} y={space.box.y + 18} text={`μ = ${meanVal.toFixed(2)}`} fill={LAB_THEME.secondary} fontSize={11.5} textAnchor="middle" />
        </g>
      )}
    </g>
  );
}

/** 9. 教学步骤流图元（step-flow） */
export function StepFlowView({
  node,
  canvasWidth,
  canvasHeight,
}: {
  node: Record<string, unknown>;
  canvasWidth: number;
  canvasHeight: number;
}) {
  const box = getBox(node, canvasWidth, canvasHeight, 24);
  const steps = Array.isArray(node.steps) ? node.steps.map((s) => String(s)).slice(0, 8) : [];
  if (!steps.length) return null;
  const active = Math.max(0, Math.min(steps.length - 1, Math.round(num(node.activeIndex, 0))));
  const gap = 14;
  const cardW = Math.max(68, (box.w - gap * (steps.length - 1)) / steps.length);
  const cardH = Math.min(54, box.h);
  const cy = box.y + cardH / 2;

  return (
    <g>
      {steps.map((label, idx) => {
        const x = box.x + idx * (cardW + gap);
        const isCurrent = idx === active;
        const isDone = idx < active;
        return (
          <g key={idx}>
            {idx > 0 && (
              <line x1={x - gap + 2} y1={cy} x2={x - 2} y2={cy} stroke={isDone || isCurrent ? LAB_THEME.primary : LAB_THEME.gridMajor} strokeWidth={2} />
            )}
            <rect
              x={x}
              y={box.y}
              width={cardW}
              height={cardH}
              rx={10}
              fill={isCurrent ? LAB_THEME.primary : isDone ? LAB_THEME.primarySoft : LAB_THEME.surface}
              stroke={isCurrent ? '#1e40af' : isDone ? '#93c5fd' : '#cbd5e1'}
              strokeWidth={isCurrent ? 2 : 1.2}
            />
            <text x={x + cardW / 2} y={cy + 4} textAnchor="middle" fontSize={11.5} fontWeight={isCurrent ? 700 : 600} fill={isCurrent ? '#ffffff' : LAB_THEME.ink}>
              {label.length > 12 ? `${label.slice(0, 11)}…` : label}
            </text>
          </g>
        );
      })}
    </g>
  );
}

/** 10. 数组/排序可视化图元（array-viz） */
export function ArrayVizView({
  node,
  canvasWidth,
  canvasHeight,
}: {
  node: Record<string, unknown>;
  canvasWidth: number;
  canvasHeight: number;
}) {
  const box = getBox(node, canvasWidth, canvasHeight, 32);
  const items = Array.isArray(node.items) ? node.items.slice(0, 20) : [];
  if (!items.length) return null;
  const activeSet = new Set(Array.isArray(node.activeIndices) ? node.activeIndices.map(Number) : []);
  const sortedSet = new Set(Array.isArray(node.sortedIndices) ? node.sortedIndices.map(Number) : []);
  const numericVals = items.map((v) => (typeof v === 'number' && Number.isFinite(v) ? v : 1));
  const maxVal = Math.max(1, ...numericVals.map(Math.abs));
  const gap = 8;
  const barW = Math.max(20, (box.w - gap * (items.length - 1)) / items.length);

  return (
    <g>
      {items.map((item, idx) => {
        const val = typeof item === 'number' ? item : idx + 1;
        const h = Math.max(24, (Math.abs(val) / maxVal) * (box.h - 46));
        const x = box.x + idx * (barW + gap);
        const y = box.y + box.h - 24 - h;
        const fill = activeSet.has(idx) ? LAB_THEME.secondary : sortedSet.has(idx) ? LAB_THEME.accent : LAB_THEME.primary;
        return (
          <g key={idx}>
            <rect x={x} y={y} width={barW} height={h} rx={6} fill={fill} opacity={0.9} />
            <LabelHalo x={x + barW / 2} y={y - 6} text={String(item)} fill={LAB_THEME.ink} fontSize={12} fontWeight={700} textAnchor="middle" />
            <text x={x + barW / 2} y={box.y + box.h - 6} textAnchor="middle" fontSize={10.5} fill={LAB_THEME.inkMuted}>
              [{idx}]
            </text>
          </g>
        );
      })}
    </g>
  );
}

/** 11. 图与树可视化图元（graph-viz） */
export function GraphVizView({
  node,
  canvasWidth,
  canvasHeight,
}: {
  node: Record<string, unknown>;
  canvasWidth: number;
  canvasHeight: number;
}) {
  const box = getBox(node, canvasWidth, canvasHeight, 24);
  const gNodes = Array.isArray(node.nodes) ? node.nodes : [];
  const gEdges = Array.isArray(node.edges) ? node.edges : [];
  const byId = new Map<string, { x: number; y: number; label: string; state: string }>();
  for (const raw of gNodes) {
    if (!raw || typeof raw !== 'object') continue;
    const rec = raw as Record<string, unknown>;
    const id = str(rec.id);
    if (!id) continue;
    const nx = num(rec.x, 0.5);
    const ny = num(rec.y, 0.5);
    byId.set(id, {
      x: nx <= 1.01 && nx >= 0 ? box.x + nx * box.w : nx,
      y: ny <= 1.01 && ny >= 0 ? box.y + ny * box.h : ny,
      label: str(rec.label, id),
      state: str(rec.state, 'idle'),
    });
  }

  return (
    <g>
      {gEdges.map((raw, idx) => {
        if (!raw || typeof raw !== 'object') return null;
        const rec = raw as Record<string, unknown>;
        const a = byId.get(str(rec.from));
        const b = byId.get(str(rec.to));
        if (!a || !b) return null;
        const st = str(rec.state, 'idle');
        const stroke = st === 'selected' ? LAB_THEME.accent : st === 'active' ? LAB_THEME.secondary : '#94a3b8';
        return (
          <g key={`ge-${idx}`}>
            <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke={stroke} strokeWidth={st === 'idle' ? 1.8 : 3.2} />
            {rec.weight !== undefined && (
              <LabelHalo x={(a.x + b.x) / 2} y={(a.y + b.y) / 2 - 5} text={String(rec.weight)} fill={stroke} fontSize={11} textAnchor="middle" />
            )}
          </g>
        );
      })}
      {Array.from(byId.entries()).map(([id, item]) => {
        const fill =
          item.state === 'active' ? LAB_THEME.secondary : item.state === 'visited' ? LAB_THEME.accent : LAB_THEME.surface;
        const textFill = item.state === 'idle' ? LAB_THEME.ink : '#ffffff';
        return (
          <g key={`gn-${id}`}>
            <circle cx={item.x} cy={item.y} r={18} fill={fill} stroke={LAB_THEME.primary} strokeWidth={2} />
            <text x={item.x} y={item.y + 4} textAnchor="middle" fontSize={12.5} fontWeight={700} fill={textFill}>
              {item.label}
            </text>
          </g>
        );
      })}
    </g>
  );
}

/** 12. 物理受力分析图元（force-diagram） */
export function ForceDiagramView({
  node,
  canvasWidth,
  canvasHeight,
}: {
  node: Record<string, unknown>;
  canvasWidth: number;
  canvasHeight: number;
}) {
  const cx = num(node.cx, canvasWidth / 2);
  const cy = num(node.cy, canvasHeight / 2);
  const bodyLabel = str(node.bodyLabel, 'm');
  const forces = Array.isArray(node.forces) ? node.forces : [];

  return (
    <g>
      <rect x={cx - 26} y={cy - 20} width={52} height={40} rx={8} fill="#e2e8f0" stroke={LAB_THEME.axis} strokeWidth={2} />
      <text x={cx} y={cy + 5} textAnchor="middle" fontSize={13} fontWeight={700} fill={LAB_THEME.ink}>
        {bodyLabel}
      </text>
      {forces.map((raw, idx) => {
        if (!raw || typeof raw !== 'object') return null;
        const f = raw as Record<string, unknown>;
        const dx = num(f.dx, 0);
        const dy = num(f.dy, 0);
        const color = normalizeThemeColor(f.color, idx % 2 === 0 ? LAB_THEME.primary : LAB_THEME.secondary, 'stroke');
        const markerId = `force-arr-${str(node.id, 'fd')}-${idx}`;
        const x2 = cx + dx;
        const y2 = cy + dy;
        const place = vectorLabelPlacement(cx, cy, x2, y2);
        return (
          <g key={idx}>
            <defs>
              <marker id={markerId} viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="5.5" markerHeight="5.5" orient="auto">
                <path d="M0 1L10 5L0 9Z" fill={color} />
              </marker>
            </defs>
            <line x1={cx} y1={cy} x2={x2} y2={y2} stroke={color} strokeWidth={2.8} markerEnd={`url(#${markerId})`} />
            {typeof f.label === 'string' && f.label && (
              <LabelHalo x={place.x} y={place.y} text={f.label} fill={color} fontSize={12} fontWeight={700} textAnchor={place.textAnchor} />
            )}
          </g>
        );
      })}
    </g>
  );
}

/** 13. 简洁电路图元（circuit） */
export function CircuitView({
  node,
  canvasWidth,
  canvasHeight,
}: {
  node: Record<string, unknown>;
  canvasWidth: number;
  canvasHeight: number;
}) {
  const box = getBox(node, canvasWidth, canvasHeight, 44);
  const elements = Array.isArray(node.elements) ? node.elements.slice(0, 4) : [];
  const currentLabel = str(node.currentLabel);
  const left = box.x + 20;
  const right = box.x + box.w - 20;
  const top = box.y + 34;
  const bottom = box.y + box.h - 30;
  const midY = (top + bottom) / 2;

  return (
    <g>
      <rect x={left} y={top} width={right - left} height={bottom - top} fill="none" stroke={LAB_THEME.axis} strokeWidth={2.2} rx={8} />
      {/* 左侧直流电源符号 */}
      <rect x={left - 14} y={midY - 22} width={28} height={44} fill={LAB_THEME.bg} />
      <line x1={left - 14} y1={midY - 8} x2={left + 14} y2={midY - 8} stroke={LAB_THEME.primary} strokeWidth={3} />
      <line x1={left - 8} y1={midY + 8} x2={left + 8} y2={midY + 8} stroke={LAB_THEME.primary} strokeWidth={2} />
      {elements.map((raw, idx) => {
        if (!raw || typeof raw !== 'object') return null;
        const el = raw as Record<string, unknown>;
        const x = left + ((idx + 1) / (elements.length + 1)) * (right - left);
        return (
          <g key={idx}>
            <rect x={x - 32} y={top - 14} width={64} height={28} rx={6} fill={LAB_THEME.surface} stroke={LAB_THEME.secondary} strokeWidth={2} />
            <text x={x} y={top + 4} textAnchor="middle" fontSize={11.5} fontWeight={700} fill={LAB_THEME.ink}>
              {str(el.label, 'R')}
            </text>
            {typeof el.value === 'string' && (
              <LabelHalo x={x} y={top + 28} text={el.value} fill={LAB_THEME.inkMuted} fontSize={11} textAnchor="middle" />
            )}
          </g>
        );
      })}
      {currentLabel && (
        <LabelHalo x={(left + right) / 2} y={bottom + 20} text={currentLabel} fill={LAB_THEME.accent} fontSize={12} fontWeight={700} textAnchor="middle" />
      )}
    </g>
  );
}

export const HIGH_LEVEL_NODE_TYPE_SET = new Set([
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
]);

export function renderHighLevelNode(
  node: Record<string, unknown>,
  key: string,
  canvasWidth: number,
  canvasHeight: number,
): JSX.Element | null {
  switch (node.type) {
    case 'axes':
      return <MathAxesView key={key} node={node} canvasWidth={canvasWidth} canvasHeight={canvasHeight} />;
    case 'transform-grid':
      return <TransformGridView key={key} node={node} canvasWidth={canvasWidth} canvasHeight={canvasHeight} />;
    case 'unit-shape':
      return <UnitShapeView key={key} node={node} canvasWidth={canvasWidth} canvasHeight={canvasHeight} />;
    case 'vector':
      return <MathVectorView key={key} node={node} canvasWidth={canvasWidth} canvasHeight={canvasHeight} />;
    case 'function-plot':
      return <FunctionPlotView key={key} node={node} canvasWidth={canvasWidth} canvasHeight={canvasHeight} />;
    case 'area-under-curve':
      return <AreaUnderCurveView key={key} node={node} canvasWidth={canvasWidth} canvasHeight={canvasHeight} />;
    case 'scatter':
      return <MathScatterView key={key} node={node} canvasWidth={canvasWidth} canvasHeight={canvasHeight} />;
    case 'distribution':
      return <DistributionView key={key} node={node} canvasWidth={canvasWidth} canvasHeight={canvasHeight} />;
    case 'step-flow':
      return <StepFlowView key={key} node={node} canvasWidth={canvasWidth} canvasHeight={canvasHeight} />;
    case 'array-viz':
      return <ArrayVizView key={key} node={node} canvasWidth={canvasWidth} canvasHeight={canvasHeight} />;
    case 'graph-viz':
      return <GraphVizView key={key} node={node} canvasWidth={canvasWidth} canvasHeight={canvasHeight} />;
    case 'force-diagram':
      return <ForceDiagramView key={key} node={node} canvasWidth={canvasWidth} canvasHeight={canvasHeight} />;
    case 'circuit':
      return <CircuitView key={key} node={node} canvasWidth={canvasWidth} canvasHeight={canvasHeight} />;
    default:
      return null;
  }
}
