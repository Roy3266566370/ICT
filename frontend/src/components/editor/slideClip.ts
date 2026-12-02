/** Slide-boundary clipping for edit mode.
 *
 * Objects remain in one DOM tree (so embedded experiments keep state), while
 * unselected objects are clipped in their own local coordinate system.  The
 * clipping rectangle is inverse-rotated into that local system, then intersected
 * with the object box, which matches PowerPoint's page-boundary clipping even
 * for rotated objects.
 */
export interface SlideClipBox {
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number;
}

type Point = readonly [number, number];

const EPSILON = 1e-7;
const EMPTY_CLIP = 'inset(50% 50% 50% 50%)';

function cross(a: Point, b: Point, p: Point): number {
  return (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
}

function signedArea(points: readonly Point[]): number {
  let area = 0;
  for (let index = 0; index < points.length; index += 1) {
    const a = points[index]!;
    const b = points[(index + 1) % points.length]!;
    area += a[0] * b[1] - b[0] * a[1];
  }
  return area / 2;
}

function intersection(a: Point, b: Point, start: Point, end: Point): Point {
  const dx = end[0] - start[0];
  const dy = end[1] - start[1];
  const edgeX = b[0] - a[0];
  const edgeY = b[1] - a[1];
  const denominator = dx * edgeY - dy * edgeX;
  if (Math.abs(denominator) < EPSILON) return end;
  const t = ((a[0] - start[0]) * edgeY - (a[1] - start[1]) * edgeX) / denominator;
  return [start[0] + dx * t, start[1] + dy * t];
}

function clipConvex(subject: readonly Point[], clip: readonly Point[]): Point[] {
  if (subject.length < 3 || clip.length < 3) return [];
  const orientation = signedArea(clip) >= 0 ? 1 : -1;
  const inside = (point: Point, a: Point, b: Point) => {
    const value = cross(a, b, point) * orientation;
    return value >= -EPSILON;
  };
  let output = [...subject];
  for (let index = 0; index < clip.length; index += 1) {
    const a = clip[index]!;
    const b = clip[(index + 1) % clip.length]!;
    const input = output;
    output = [];
    if (!input.length) break;
    let previous = input[input.length - 1]!;
    for (const current of input) {
      const currentInside = inside(current, a, b);
      const previousInside = inside(previous, a, b);
      if (currentInside) {
        if (!previousInside) output.push(intersection(a, b, previous, current));
        output.push(current);
      } else if (previousInside) {
        output.push(intersection(a, b, previous, current));
      }
      previous = current;
    }
  }
  return output;
}

function format(value: number): string {
  const rounded = Math.round(value * 100) / 100;
  return Object.is(rounded, -0) ? '0' : String(rounded);
}

/**
 * CSS clip-path needed to hide the part of `node` outside the slide.
 * Returns undefined when the complete transformed object is already inside.
 */
export function slideClipPath(node: SlideClipBox, pageWidth: number, pageHeight: number): string | undefined {
  if (node.width <= 0 || node.height <= 0 || pageWidth <= 0 || pageHeight <= 0) return undefined;
  const angle = node.rotation * Math.PI / 180;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const cx = node.x + node.width / 2;
  const cy = node.y + node.height / 2;
  const toPage = ([lx, ly]: Point): Point => {
    const dx = lx - node.width / 2;
    const dy = ly - node.height / 2;
    return [cx + cos * dx - sin * dy, cy + sin * dx + cos * dy];
  };
  const objectCorners = [
    [0, 0], [node.width, 0], [node.width, node.height], [0, node.height],
  ] as const;
  const pageCorners = objectCorners.map(toPage);
  const fullyInside = pageCorners.every(([x, y]) =>
    x >= -EPSILON && x <= pageWidth + EPSILON && y >= -EPSILON && y <= pageHeight + EPSILON);
  if (fullyInside) return undefined;

  const toLocal = ([px, py]: Point): Point => {
    const dx = px - cx;
    const dy = py - cy;
    return [
      node.width / 2 + cos * dx + sin * dy,
      node.height / 2 - sin * dx + cos * dy,
    ];
  };
  const inverseSlide = [
    [0, 0], [pageWidth, 0], [pageWidth, pageHeight], [0, pageHeight],
  ] as const;
  const visible = clipConvex(objectCorners, inverseSlide.map(toLocal));
  if (visible.length < 3) return EMPTY_CLIP;
  return `polygon(${visible.map(([x, y]) => `${format(x)}px ${format(y)}px`).join(', ')})`;
}
