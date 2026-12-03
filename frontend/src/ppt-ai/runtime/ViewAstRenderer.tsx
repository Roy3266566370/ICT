import { useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import katex from 'katex';
import { validateViewAst } from '@/ppt-ai/sandbox/protocol';
import { extractDragHandles, mapDragPointWithMeta, type DragHandleSpec } from './viewAstDrag';
import {
  computeAutoFitTransform,
  isEchoedSourceText,
  LAB_THEME,
  normalizeAxesDataSpace,
  normalizeTextOpacity,
  normalizeThemeColor,
  resolveTextCollisions,
  vectorLabelPlacement,
  type ViewportFitTransform,
} from './viewAstPolish';
import { HIGH_LEVEL_NODE_TYPE_SET, renderHighLevelNode } from './HighLevelNodeViews';
import { ChartNodeView } from './ChartNodeView';
import { MermaidNodeView } from './MermaidNodeView';
import { Scene3dNodeView } from './Scene3dNodeView';

interface Props {
  ast: Record<string, unknown>;
  className?: string;
  bindings?: string[];
  interactive?: boolean;
  /** 原稿标题与正文切片：用于在渲染层自动过滤模型在画布上复刻的装饰性原稿文字 */
  sourceTexts?: string[];
  onParamChange?: (patch: Record<string, number>) => void;
}

function num(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function styleOf(node: Record<string, unknown>, defaults: Record<string, string | number | boolean> = {}) {
  const raw = node.style;
  const style: Record<string, string | number | boolean> = { ...defaults };
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const source = raw as Record<string, unknown>;
    for (const key of ['fill', 'stroke', 'strokeWidth', 'opacity', 'fontSize', 'fontWeight', 'textAnchor', 'align']) {
      const value = source[key];
      if (typeof value === 'string' || typeof value === 'number') style[key] = value;
    }
    for (const key of ['arrowStart', 'arrowEnd']) {
      if (typeof source[key] === 'boolean') style[key] = source[key];
    }
    if (Array.isArray(source.dash)) style.dashArray = source.dash.filter((item) => typeof item === 'number').join(' ');
  }
  return style;
}

function pointsText(value: unknown): string {
  if (!Array.isArray(value)) return '';
  return value
    .filter((point): point is number[] => Array.isArray(point) && typeof point[0] === 'number' && typeof point[1] === 'number')
    .map((point) => `${point[0]},${point[1]}`)
    .join(' ');
}

function RenderNode({
  node,
  keyPrefix,
  canvasWidth,
  canvasHeight,
  adjustedTextPositions,
}: {
  node: Record<string, unknown>;
  keyPrefix: string;
  canvasWidth: number;
  canvasHeight: number;
  adjustedTextPositions: Map<string, { x: number; y: number }>;
}) {
  const type = str(node.type);
  const id = str(node.id);
  const key = `${keyPrefix}${id}`;

  if (HIGH_LEVEL_NODE_TYPE_SET.has(type)) {
    return renderHighLevelNode(node, key, canvasWidth, canvasHeight);
  }

  if (type === 'group') {
    const children = Array.isArray(node.children)
      ? node.children.filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
      : [];
    return (
      <g key={key} transform={`translate(${num(node.x)},${num(node.y)})`}>
        {children.map((child, index) => (
          <RenderNode
            key={`${key}-${index}`}
            node={child}
            keyPrefix={`${key}-`}
            canvasWidth={canvasWidth}
            canvasHeight={canvasHeight}
            adjustedTextPositions={adjustedTextPositions}
          />
        ))}
      </g>
    );
  }

  const style = styleOf(node);
  const fill = normalizeThemeColor(style.fill, 'none', 'fill');
  const stroke = normalizeThemeColor(style.stroke, 'none', 'stroke');
  const strokeWidth = num(style.strokeWidth, 1);

  if (type === 'text') {
    const pos = adjustedTextPositions.get(id) ?? { x: num(node.x), y: num(node.y) };
    const textFill = normalizeThemeColor(style.fill, LAB_THEME.ink, 'text');
    const opacity = normalizeTextOpacity(style.opacity);
    return (
      <text
        key={key}
        x={pos.x}
        y={pos.y}
        fill={textFill}
        fontSize={num(style.fontSize, 13)}
        fontWeight={num(style.fontWeight, 500) as number}
        textAnchor={str(style.textAnchor, 'start') as 'start' | 'middle' | 'end'}
        opacity={opacity}
        stroke={LAB_THEME.bg}
        strokeWidth={3.6}
        strokeLinejoin="round"
        paintOrder="stroke"
        style={{ fontVariantNumeric: 'tabular-nums' }}
      >
        {str(node.text)}
      </text>
    );
  }
  if (type === 'point') {
    const ptFill = normalizeThemeColor(style.fill, LAB_THEME.primary, 'fill');
    return (
      <circle
        key={key}
        cx={num(node.x)}
        cy={num(node.y)}
        r={num(node.r, 3.6)}
        fill={ptFill}
        stroke="#ffffff"
        strokeWidth={1.2}
        opacity={num(style.opacity, 1)}
      />
    );
  }
  if (type === 'line') {
    const lineStroke = normalizeThemeColor(style.stroke, '#334155', 'stroke');
    const hasArrow = style.arrowStart === true || style.arrowEnd === true;
    const markerId = `ast-arrow-${key}`;
    return (
      <g key={key}>
        {hasArrow && (
          <defs>
            <marker id={markerId} viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="4.8" markerHeight="4.8" orient="auto-start-reverse">
              <path d="M0 1L10 5L0 9Z" fill={lineStroke} />
            </marker>
          </defs>
        )}
        <line
          x1={num(node.x1)}
          y1={num(node.y1)}
          x2={num(node.x2)}
          y2={num(node.y2)}
          stroke={lineStroke}
          strokeWidth={strokeWidth}
          opacity={num(style.opacity, 1)}
          strokeDasharray={typeof style.dashArray === 'string' ? style.dashArray : undefined}
          markerStart={style.arrowStart === true ? `url(#${markerId})` : undefined}
          markerEnd={style.arrowEnd === true ? `url(#${markerId})` : undefined}
        />
      </g>
    );
  }
  if (type === 'polyline') {
    return (
      <polyline
        key={key}
        points={pointsText(node.points)}
        fill={fill}
        stroke={normalizeThemeColor(style.stroke, '#334155', 'stroke')}
        strokeWidth={strokeWidth}
        strokeLinejoin="round"
        opacity={num(style.opacity, 1)}
      />
    );
  }
  if (type === 'polygon') {
    return (
      <polygon
        key={key}
        points={pointsText(node.points)}
        fill={fill}
        stroke={normalizeThemeColor(style.stroke, LAB_THEME.primary, 'stroke')}
        strokeWidth={strokeWidth}
        strokeLinejoin="round"
        opacity={num(style.opacity, 1)}
      />
    );
  }
  if (type === 'arrow') {
    const arrowStroke = normalizeThemeColor(style.stroke, LAB_THEME.secondary, 'stroke');
    const x1 = num(node.x1);
    const y1 = num(node.y1);
    const x2 = num(node.x2);
    const y2 = num(node.y2);
    const markerId = `ast-arrow-node-${key}`;
    const label = str(node.label);
    const placement = vectorLabelPlacement(x1, y1, x2, y2);
    return (
      <g key={key}>
        <defs>
          <marker id={markerId} viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="5.2" markerHeight="5.2" orient="auto-start-reverse">
            <path d="M0 1L10 5L0 9Z" fill={arrowStroke} />
          </marker>
        </defs>
        <line
          x1={x1}
          y1={y1}
          x2={x2}
          y2={y2}
          stroke={arrowStroke}
          strokeWidth={num(style.strokeWidth, 2.5)}
          opacity={num(style.opacity, 1)}
          strokeDasharray={typeof style.dashArray === 'string' ? style.dashArray : undefined}
          markerStart={style.arrowStart === true ? `url(#${markerId})` : undefined}
          markerEnd={`url(#${markerId})`}
        />
        {label && (
          <text
            x={placement.x}
            y={placement.y}
            fill={arrowStroke}
            fontSize={num(style.fontSize, 12.5)}
            fontWeight={700}
            textAnchor={placement.textAnchor}
            stroke={LAB_THEME.bg}
            strokeWidth={3.6}
            strokeLinejoin="round"
            paintOrder="stroke"
          >
            {label}
          </text>
        )}
      </g>
    );
  }
  if (type === 'rect') {
    return (
      <rect
        key={key}
        x={num(node.x)}
        y={num(node.y)}
        width={Math.max(0, num(node.w))}
        height={Math.max(0, num(node.h))}
        fill={fill}
        stroke={stroke}
        strokeWidth={strokeWidth}
        opacity={num(style.opacity, 1)}
        rx={num(node.rx, 4)}
      />
    );
  }
  if (type === 'circle') {
    return (
      <circle
        key={key}
        cx={num(node.cx)}
        cy={num(node.cy)}
        r={Math.max(0, num(node.r))}
        fill={fill}
        stroke={stroke}
        strokeWidth={strokeWidth}
        opacity={num(style.opacity, 1)}
      />
    );
  }
  if (type === 'curve') {
    const points = Array.isArray(node.series) ? node.series : [];
    const path = points
      .filter((point): point is number[] => Array.isArray(point) && typeof point[0] === 'number' && typeof point[1] === 'number')
      .map((point, index) => `${index === 0 ? 'M' : 'L'}${point[0]},${point[1]}`)
      .join(' ');
    return (
      <path
        key={key}
        d={path}
        fill="none"
        stroke={normalizeThemeColor(style.stroke, LAB_THEME.primary, 'stroke')}
        strokeWidth={num(style.strokeWidth, 2.4)}
        opacity={num(style.opacity, 1)}
        strokeLinejoin="round"
      />
    );
  }
  if (type === 'heatmap') {
    const cells = Array.isArray(node.cells) ? node.cells : [];
    const xMin = num(node.x_min, 0);
    const xMax = num(node.x_max, 1);
    const yMin = num(node.y_min, 0);
    const yMax = num(node.y_max, 1);
    return (
      <g key={key}>
        {cells.slice(0, 2000).map((cell, index) => {
          if (!Array.isArray(cell) || cell.length < 3) return null;
          const x = num(cell[0]);
          const y = num(cell[1]);
          const value = num(cell[2]);
          const opacity = Math.max(0.08, Math.min(1, value));
          return (
            <rect
              key={index}
              x={40 + x * (canvasWidth - 80)}
              y={canvasHeight - 40 - ((y + 1) * (canvasHeight - 80)) / Math.max(1, yMax - yMin)}
              width={(canvasWidth - 80) / Math.max(1, xMax - xMin)}
              height={(canvasHeight - 80) / Math.max(1, yMax - yMin)}
              fill={LAB_THEME.primary}
              opacity={opacity}
            />
          );
        })}
      </g>
    );
  }
  if (type === 'mermaid' || type === 'chart' || type === 'scene3d' || type === 'formula') {
    return null;
  }
  return null;
}

function FormulaOverlay({
  node,
  canvasWidth,
  canvasHeight,
  fit,
}: {
  node: Record<string, unknown>;
  canvasWidth: number;
  canvasHeight: number;
  fit: ViewportFitTransform;
}) {
  const tex = str(node.tex);
  const style = styleOf(node);
  const html = useMemo(() => {
    try {
      return katex.renderToString(tex, { throwOnError: false, trust: false, strict: false });
    } catch {
      return '';
    }
  }, [tex]);
  const rawX = num(node.x);
  const rawY = num(node.y);
  const px = fit.applied ? rawX * fit.scale + fit.tx : rawX;
  const py = fit.applied ? rawY * fit.scale + fit.ty : rawY;
  const clampedX = Math.max(12, Math.min(canvasWidth - 12, px));
  const clampedY = Math.max(16, Math.min(canvasHeight - 16, py));
  const left = `${(clampedX / Math.max(1, canvasWidth)) * 100}%`;
  const top = `${(clampedY / Math.max(1, canvasHeight)) * 100}%`;
  const align = str(style.align, 'left');
  const transform =
    align === 'center' ? 'translate(-50%, -50%)' : align === 'right' ? 'translate(-100%, -50%)' : 'translate(0, -50%)';
  const fill = normalizeThemeColor(style.fill, LAB_THEME.ink, 'text');
  return (
    <div
      data-ast-formula={str(node.id)}
      style={{
        position: 'absolute',
        left,
        top,
        transform,
        pointerEvents: 'none',
        color: fill,
        fontSize: `${num(style.fontSize, 14)}px`,
        lineHeight: 1.25,
        whiteSpace: 'nowrap',
        padding: '2px 6px',
        borderRadius: '6px',
        backgroundColor: 'rgba(248, 250, 252, 0.88)',
        boxShadow: '0 1px 2px rgba(15, 23, 42, 0.06)',
      }}
      dangerouslySetInnerHTML={html ? { __html: html } : undefined}
    >
      {!html ? tex : null}
    </div>
  );
}

export function ViewAstRenderer({
  ast,
  className,
  bindings = [],
  interactive = true,
  sourceTexts = [],
  onParamChange,
}: Props) {
  const svgRef = useRef<SVGSVGElement>(null);
  const draggingRef = useRef<{ pointerId: number; handle: DragHandleSpec } | null>(null);
  const [hoveredHandleId, setHoveredHandleId] = useState<string | null>(null);
  const [activeHandleId, setActiveHandleId] = useState<string | null>(null);
  const [dragReadout, setDragReadout] = useState<{ handleId: string; text: string; clamped: boolean } | null>(null);

  const errors = useMemo(() => validateViewAst(ast, bindings), [ast, bindings]);
  const rawDragHandles = useMemo(() => extractDragHandles(ast), [ast]);

  const width = num(ast.width, 720);
  const height = num(ast.height, 420);

  const rawNodes = useMemo(
    () =>
      Array.isArray(ast.nodes)
        ? ast.nodes.filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
        : [],
    [ast.nodes],
  );

  // 渲染层兜底 1：过滤复刻的原稿标题/大段正文文字 + 修正混用 axes 数据域坐标的叠放图元
  const { nodes, handles: dragHandles } = useMemo(() => {
    const filtered = !sourceTexts.length
      ? rawNodes
      : rawNodes.filter((node) => {
          if (node.type === 'text' && typeof node.text === 'string') {
            return !isEchoedSourceText(node.text, sourceTexts);
          }
          return true;
        });
    return normalizeAxesDataSpace(filtered, rawDragHandles, width, height);
  }, [rawNodes, rawDragHandles, sourceTexts, width, height]);

  // 渲染层兜底 2：安全区自动等比缩放与居中
  const fit = useMemo(() => computeAutoFitTransform(nodes, width, height, 20), [nodes, width, height]);

  // 渲染层兜底 3：顶层文字节点碰撞避让
  const adjustedTextPositions = useMemo(() => {
    const textItems = nodes
      .filter((n) => n.type === 'text' && typeof n.id === 'string' && typeof n.text === 'string')
      .map((n) => {
        const style = styleOf(n);
        const anchor = str(style.textAnchor, 'start');
        return {
          id: str(n.id),
          x: num(n.x),
          y: num(n.y),
          text: str(n.text),
          fontSize: num(style.fontSize, 13),
          anchor: (anchor === 'middle' || anchor === 'end' ? anchor : 'start') as 'start' | 'middle' | 'end',
        };
      });
    return resolveTextCollisions(textItems, width, height);
  }, [nodes, width, height]);

  if (errors.length) {
    return (
      <p className="ppt-ai-view-error" role="alert">
        视图未通过白名单校验：{errors[0]}
      </p>
    );
  }

  const overlayNodes = nodes.filter((node) => {
    const t = str(node.type);
    return t === 'mermaid' || t === 'scene3d' || t === 'formula';
  });

  const emitDrag = (handle: DragHandleSpec, clientX: number, clientY: number) => {
    const svg = svgRef.current;
    if (!svg || !onParamChange) return;
    const screen = svg.getScreenCTM();
    if (!screen) return;
    const { x: rawVx, y: rawVy } = new DOMPoint(clientX, clientY).matrixTransform(screen.inverse());
    // 若画布触发了安全区缩放居中，把屏幕点精确逆变换回原 AST 坐标系
    const vx = fit.applied ? (rawVx - fit.tx) / fit.scale : rawVx;
    const vy = fit.applied ? (rawVy - fit.ty) / fit.scale : rawVy;
    const { patch, clampedX, clampedY } = mapDragPointWithMeta(handle, vx, vy);
    const entries = Object.entries(patch);
    if (entries.length > 0) {
      onParamChange(patch);
      setDragReadout({
        handleId: handle.id,
        text: entries.map(([k, v]) => `${k}=${Number(v.toFixed(2))}`).join(', '),
        clamped: clampedX || clampedY,
      });
    }
  };

  const onHandlePointerDown = (handle: DragHandleSpec, event: ReactPointerEvent<SVGGElement>) => {
    if (!interactive || !onParamChange || event.button !== 0) return;
    event.stopPropagation();
    draggingRef.current = { pointerId: event.pointerId, handle };
    setActiveHandleId(handle.id);
    event.currentTarget.setPointerCapture(event.pointerId);
    emitDrag(handle, event.clientX, event.clientY);
  };

  const onHandlePointerMove = (event: ReactPointerEvent<SVGGElement>) => {
    const active = draggingRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    event.stopPropagation();
    emitDrag(active.handle, event.clientX, event.clientY);
  };

  const onHandlePointerUp = (event: ReactPointerEvent<SVGGElement>) => {
    const active = draggingRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    draggingRef.current = null;
    setActiveHandleId(null);
    setDragReadout(null);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const contentGroup = (
    <g transform={fit.applied ? `translate(${fit.tx.toFixed(2)},${fit.ty.toFixed(2)}) scale(${fit.scale.toFixed(4)})` : undefined}>
      {nodes.map((node, index) => {
        const nodeType = str(node.type);
        if (nodeType === 'chart') {
          return <ChartNodeView key={`chart-${index}`} node={node} canvasWidth={width} canvasHeight={height} />;
        }
        if (nodeType === 'mermaid' || nodeType === 'scene3d' || nodeType === 'formula') return null;
        return (
          <RenderNode
            key={`node-${index}`}
            node={node}
            keyPrefix=""
            canvasWidth={width}
            canvasHeight={height}
            adjustedTextPositions={adjustedTextPositions}
          />
        );
      })}
      {interactive &&
        onParamChange &&
        dragHandles.map((handle) => {
          const isHovered = hoveredHandleId === handle.id;
          const isDragging = activeHandleId === handle.id;
          const handleColor = normalizeThemeColor(handle.color, LAB_THEME.secondary, 'stroke');
          const readout = dragReadout?.handleId === handle.id ? dragReadout : null;
          const labelX = handle.x > width - 140 ? handle.x - 16 : handle.x + 16;
          const labelAnchor = handle.x > width - 140 ? 'end' : 'start';
          const labelY = isDragging || isHovered
            ? (handle.y < 36 ? handle.y + 22 : handle.y - 14)
            : (handle.y > height - 34 ? handle.y - 14 : handle.y + 20);

          return (
            <g key={`drag-${handle.id}`}>
              <g
                data-ast-drag-handle={handle.id}
                role="slider"
                tabIndex={0}
                aria-label={handle.label || `拖动手柄 ${handle.id}`}
                style={{ cursor: isDragging ? 'grabbing' : 'grab', transition: 'transform 0.12s ease' }}
                onPointerEnter={() => setHoveredHandleId(handle.id)}
                onPointerLeave={() => setHoveredHandleId((cur) => (cur === handle.id ? null : cur))}
                onPointerDown={(event) => onHandlePointerDown(handle, event)}
                onPointerMove={onHandlePointerMove}
                onPointerUp={onHandlePointerUp}
                onKeyDown={(event) => {
                  const step = event.shiftKey ? 16 : 6;
                  const delta =
                    event.key === 'ArrowLeft'
                      ? [-step, 0]
                      : event.key === 'ArrowRight'
                        ? [step, 0]
                        : event.key === 'ArrowUp'
                          ? [0, -step]
                          : event.key === 'ArrowDown'
                            ? [0, step]
                            : null;
                  if (!delta) return;
                  event.preventDefault();
                  event.stopPropagation();
                  const { patch } = mapDragPointWithMeta(handle, handle.x + delta[0]!, handle.y + delta[1]!);
                  if (Object.keys(patch).length > 0) onParamChange(patch);
                }}
              >
                <circle
                  cx={handle.x}
                  cy={handle.y}
                  r={isDragging ? 20 : isHovered ? 18 : 14}
                  fill={handleColor}
                  fillOpacity={isDragging ? 0.24 : isHovered ? 0.18 : 0.12}
                />
                <circle
                  cx={handle.x}
                  cy={handle.y}
                  r={isDragging ? 8.5 : isHovered ? 7.8 : 6.8}
                  fill={handleColor}
                  stroke="#ffffff"
                  strokeWidth={2.2}
                />
              </g>
              {(handle.label || readout) && (
                <text
                  x={labelX}
                  y={labelY}
                  fontSize={11.5}
                  fontWeight={700}
                  textAnchor={labelAnchor}
                  fill={readout?.clamped ? LAB_THEME.danger : handleColor}
                  stroke={LAB_THEME.bg}
                  strokeWidth={3.8}
                  strokeLinejoin="round"
                  paintOrder="stroke"
                  style={{ pointerEvents: 'none', userSelect: 'none', fontVariantNumeric: 'tabular-nums' }}
                >
                  {readout ? `${readout.text}${readout.clamped ? ' · 已到边界' : ''}` : handle.label}
                </text>
              )}
            </g>
          );
        })}
    </g>
  );

  const svgEl = (
    <svg
      ref={svgRef}
      className={overlayNodes.length ? undefined : className}
      style={overlayNodes.length ? { width: '100%', height: 'auto', display: 'block' } : undefined}
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label="专用视图"
    >
      <rect x="0" y="0" width={width} height={height} fill={LAB_THEME.bg} rx="12" />
      {contentGroup}
    </svg>
  );

  if (!overlayNodes.length) {
    return svgEl;
  }
  return (
    <div className={className} style={{ position: 'relative', width: '100%' }}>
      {svgEl}
      {overlayNodes.map((node, index) => {
        const nodeType = str(node.type);
        if (nodeType === 'formula') {
          return <FormulaOverlay key={`formula-${index}`} node={node} canvasWidth={width} canvasHeight={height} fit={fit} />;
        }
        const overlay = fit.applied ? {
          ...node,
          x: num(node.x, 16) * fit.scale + fit.tx,
          y: num(node.y, 16) * fit.scale + fit.ty,
          w: num(node.w, width - 32) * fit.scale,
          h: num(node.h, height - 32) * fit.scale,
        } : node;
        if (nodeType === 'scene3d') {
          return <Scene3dNodeView key={`scene3d-${index}`} node={overlay} canvasWidth={width} canvasHeight={height} />;
        }
        return <MermaidNodeView key={`mermaid-${index}`} node={overlay} canvasWidth={width} canvasHeight={height} />;
      })}
    </div>
  );
}

export default ViewAstRenderer;
