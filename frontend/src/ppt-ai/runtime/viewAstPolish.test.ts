import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeAutoFitTransform,
  estimateTextWidth,
  isEchoedSourceText,
  normalizeAxesDataSpace,
  normalizeTextOpacity,
  normalizeThemeColor,
  resolveTextCollisions,
  vectorLabelPlacement,
} from './viewAstPolish.ts';
import { mapDragPointWithMeta, type DragHandleSpec } from './viewAstDrag.ts';

describe('viewAstPolish 渲染层兜底', () => {
  it('低对比度浅灰/浅白文字自动加深，低透明度文字自动拉高', () => {
    assert.notEqual(normalizeThemeColor('#e2e8f0', '#0f172a', 'text'), '#e2e8f0');
    assert.notEqual(normalizeThemeColor('#f1f5f9', '#0f172a', 'text'), '#f1f5f9');
    assert.ok(normalizeTextOpacity(0.25) >= 0.85);
  });

  it('过滤模型复刻的原稿标题与大段正文，但保留公式与数值读数', () => {
    const sources = ['用空间视角 理解矩阵运算', '矩阵作用在向量上，代表一种空间变化。乘法·求逆·特征分解·SVD'];
    assert.equal(isEchoedSourceText('用空间视角 理解矩阵运算', sources), true);
    assert.equal(isEchoedSourceText('矩阵作用在向量上，代表一种空间变化', sources), true);
    assert.equal(isEchoedSourceText('det A = ad - bc = 1.00', sources), false);
    assert.equal(isEchoedSourceText('(1.00, 0.00)', sources), false);
  });

  it('节点超出画布时自动计算等比缩放与居中变换', () => {
    const oobNodes = [
      { id: 'r1', type: 'rect', x: 500, y: -40, w: 320, h: 480 },
      { id: 'c1', type: 'circle', cx: 800, cy: 200, r: 40 },
    ];
    const fit = computeAutoFitTransform(oobNodes, 720, 420, 20);
    assert.equal(fit.applied, true);
    assert.ok(fit.scale < 1 && fit.scale > 0.3);
  });

  it('放大并居中角落里的主图表，远处的孤立节点不压缩主图', () => {
    const fit = computeAutoFitTransform([
      { type: 'chart', x: 50, y: 70, w: 240, h: 160 },
      { type: 'point', x: 9000, y: 200 },
    ], 720, 420);
    assert.ok(fit.applied && fit.scale > 2);
    assert.ok(Math.abs(170 * fit.scale + fit.tx - 360) < 1e-8);
    assert.ok(Math.abs(150 * fit.scale + fit.ty - 210) < 1e-8);
  });

  it('按高层图元的 box 计算内容并保持默认全幅图元大小', () => {
    assert.ok(computeAutoFitTransform([
      { type: 'function-plot', box: { x: 80, y: 75, w: 180, h: 110 } },
    ], 720, 420).scale > 1);
    assert.equal(computeAutoFitTransform([{ type: 'function-plot' }], 720, 420).applied, false);
  });

  it('重叠文字自动垂直避让，且向量标签按象限选择朝向', () => {
    const adjusted = resolveTextCollisions(
      [
        { id: 't1', x: 200, y: 200, text: '(1.00, 0.00)', fontSize: 13, anchor: 'start' },
        { id: 't2', x: 205, y: 202, text: '(0.00, 1.00)', fontSize: 13, anchor: 'start' },
      ],
      720,
      420,
    );
    const p1 = adjusted.get('t1')!;
    const p2 = adjusted.get('t2')!;
    assert.ok(Math.abs(p1.y - p2.y) >= 12);

    const rightUp = vectorLabelPlacement(100, 200, 180, 140);
    assert.equal(rightUp.textAnchor, 'start');
    const leftDown = vectorLabelPlacement(100, 200, 30, 260);
    assert.equal(leftDown.textAnchor, 'end');
  });

  it('自动将混用 axes 数据域坐标的回归线、预测点与拖动手柄映射回像素坐标并防止中文右缘裁切', () => {
    const rawNodes = [
      { id: 'axes', type: 'axes', box: { x: 70, y: 55, w: 580, h: 310 }, x_min: 0, x_max: 2500, y_min: 0, y_max: 400 },
      { id: 'fitline', type: 'polyline', points: [[0, 50], [2500, 350]] },
      { id: 'predpoint', type: 'point', x: 2400, y: 338 },
      { id: 'predlabel', type: 'text', x: 2410, y: 328, text: '预测: $338k', style: { fontSize: 14 } },
      { id: 'readout', type: 'text', x: 70, y: 30, text: '面积: 2400 ft² 预测价格: $338k', style: { fontSize: 16 } },
    ];
    const rawHandles: DragHandleSpec[] = [{
      type: 'drag-handle',
      id: 'h1',
      x: 2400,
      y: 338,
      xParam: 'size',
      bounds: { xMin: 0, xMax: 2500, yMin: 0, yMax: 400 },
      valueRange: { x: [300, 2400] },
    }];
    const { nodes, handles, mapped } = normalizeAxesDataSpace(rawNodes, rawHandles, 720, 420);
    assert.equal(mapped, true);

    const fitLine = nodes.find((n) => n.id === 'fitline') as { points: [number, number][] };
    // 正斜率回归线在 SVG 像素坐标系中终点 y 必须小于起点 y（向上倾斜）
    assert.ok(fitLine.points[1]![1] < fitLine.points[0]![1]);
    assert.ok(fitLine.points[0]![0] === 70 && fitLine.points[1]![0] === 650);

    const pt = nodes.find((n) => n.id === 'predpoint') as { x: number; y: number };
    assert.ok(pt.x > 600 && pt.x < 650 && pt.y > 80 && pt.y < 140);

    const readout = nodes.find((n) => n.id === 'readout') as { x: number; y: number };
    assert.equal(readout.x, 70);
    assert.equal(readout.y, 30);

    // 映射后的标签与 CJK 宽度估算均应完全落在画布安全区内
    const lbl = nodes.find((n) => n.id === 'predlabel') as { x: number; y: number; text: string };
    const placed = resolveTextCollisions(
      [{ id: 'predlabel', x: lbl.x, y: lbl.y, text: lbl.text, fontSize: 14, anchor: 'start' }],
      720,
      420,
    ).get('predlabel')!;
    assert.ok(placed.x + estimateTextWidth(lbl.text, 14) <= 720 - 12);

    assert.equal(handles[0]!.bounds.xMin, 70);
    assert.equal(handles[0]!.bounds.xMax, 650);
  });

  it('正常像素坐标系的 axes 图元不会被误映射', () => {
    const rawNodes = [
      { id: 'axes', type: 'axes', box: { x: 46, y: 62, w: 286, h: 284 }, x_min: -3, x_max: 3, y_min: -0.5, y_max: 2.5 },
      { id: 'line', type: 'line', x1: 376, y1: 150, x2: 672, y2: 150 },
    ];
    const { mapped } = normalizeAxesDataSpace(rawNodes, [], 720, 420);
    assert.equal(mapped, false);
  });
});

describe('viewAstDrag 手柄吸附与越界提示', () => {
  it('按 snap 步进吸附并在越界时返回 clamped 标记', () => {
    const handle: DragHandleSpec = {
      type: 'drag-handle',
      id: 'h1',
      x: 200,
      y: 200,
      xParam: 'a',
      yParam: 'c',
      snap: 0.25,
      bounds: { xMin: 100, xMax: 300, yMin: 100, yMax: 300 },
      valueRange: { x: [-2, 2], y: [-2, 2] },
    };
    const snapped = mapDragPointWithMeta(handle, 253, 148);
    assert.equal(snapped.patch.a, 1);
    assert.equal(snapped.patch.c, 1);
    assert.equal(snapped.clampedX, false);

    const clamped = mapDragPointWithMeta(handle, 400, 50);
    assert.equal(clamped.patch.a, 2);
    assert.equal(clamped.patch.c, 2);
    assert.equal(clamped.clampedX, true);
    assert.equal(clamped.clampedY, true);
  });
});
