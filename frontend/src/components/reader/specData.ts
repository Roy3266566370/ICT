/**
 * `specData.ts` —— 从材料详情中读取内嵌的 iSpec 定义。
 */
import type { MaterialDetail } from '@/api/types';
import { validateISpecLite } from '@/ispec/types';
import type { ISpec } from '@/ispec/types';

const SPEC_FIELDS = ['ispec', 'ispecs', 'spec', 'specs'] as const;
const CONTAINER_FIELDS = ['objects', 'items', 'data'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isISpecShape(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && value['spec_version'] === '1.0' && typeof value['object_id'] === 'string';
}

/** 递归收集 iSpec（最多两层，避免把任意大对象翻遍）。 */
function collectSpecs(value: unknown, depth: number, acc: ISpec[]): void {
  if (depth > 2) return;
  if (Array.isArray(value)) {
    value.forEach((item) => collectSpecs(item, depth + 1, acc));
    return;
  }
  if (!isRecord(value)) return;

  if (isISpecShape(value)) {
    if (validateISpecLite(value).length === 0) acc.push(value as unknown as ISpec);
    return;
  }

  for (const field of SPEC_FIELDS) collectSpecs(value[field], depth + 1, acc);
  for (const field of CONTAINER_FIELDS) collectSpecs(value[field], depth + 1, acc);
}

/** 材料详情里下发的 iSpec（按扩展字段兼容读取并去重）。 */
export function readEmbeddedSpecs(detail: MaterialDetail | null): ISpec[] {
  if (detail === null) return [];
  const raw: ISpec[] = [];
  collectSpecs(detail as unknown, 0, raw);
  const seen = new Set<string>();
  return raw.filter((spec) => {
    const key = `${spec.object_id}:${spec.kind}:${spec.parameters.length}:${spec.views.length}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
