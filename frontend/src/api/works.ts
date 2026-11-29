/**
 * works.ts —— 定象坊 API 客户端：作品存取、发布画廊、fork。
 */
import type { ListingOptions } from './plazaTypes';
import { requestJson } from './client';
import type { CanvasDoc } from '@/canvas/types.ts';

const P = '/api/v1';

export interface WorkSummary {
  work_id: string;
  title: string;
  node_count: number;
  revision: number;
  forked_from_share: string | null;
  created_at: string;
  updated_at: string;
}

export interface ShareSummary {
  share_id: string;
  work_id: string;
  can_delete?: boolean;
  title: string;
  node_count: number;
  forks: number;
  published_at: string;
  allow_fork?: boolean;
}

export interface WorkShareDoc {
  share_id: string;
  work_id: string;
  title: string;
  published_at: string;
  document: CanvasDoc;
  allow_fork?: boolean;
}

export interface BlueprintDto {
  id: string;
  kind: 'composite' | 'aiRule';
  title: string;
  summary: string;
  blueprint: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export const blueprintsApi = {
  list: (limit = 200, accountScope?: string) =>
    requestJson<{ items: BlueprintDto[] }>(`${P}/workshop/blueprints?limit=${limit}`, undefined, { accountScope }),
  save: (input: {
    id?: string;
    kind: 'composite' | 'aiRule';
    title: string;
    summary?: string;
    blueprint: Record<string, unknown>;
  }, accountScope?: string) =>
    requestJson<BlueprintDto>(`${P}/workshop/blueprints`, {
      method: 'POST',
      body: JSON.stringify(input),
    }, { accountScope }),
  remove: (blueprintId: string, accountScope?: string) =>
    requestJson<void>(`${P}/workshop/blueprints/${encodeURIComponent(blueprintId)}`, {
      method: 'DELETE',
    }, { accountScope }),
};

export const worksApi = {
  create: (document: CanvasDoc, title?: string, accountScope?: string) =>
    requestJson<{ work_id: string; revision: number; document: CanvasDoc }>(`${P}/works`, {
      method: 'POST',
      body: JSON.stringify({ document, title: title ?? document.title }),
    }, { accountScope }),
  list: () => requestJson<{ works: WorkSummary[] }>(`${P}/works`),
  get: (workId: string, accountScope?: string) =>
    requestJson<{ work_id: string; revision: number; document: CanvasDoc; forked_from_share: string | null }>(
      `${P}/works/${encodeURIComponent(workId)}`,
      undefined,
      { accountScope },
    ),
  save: (workId: string, revision: number, document: CanvasDoc, title?: string, keepalive?: boolean, accountScope?: string) => {
    const body = JSON.stringify({ expected_revision: revision, document, title });
    return requestJson<{ work_id: string; revision: number; document: CanvasDoc }>(
      `${P}/works/${encodeURIComponent(workId)}`,
      {
        method: 'PATCH',
        body,
        ...(keepalive && new TextEncoder().encode(body).byteLength < 60_000 ? { keepalive: true } : {}),
      },
      { accountScope },
    );
  },
  remove: (workId: string) =>
    requestJson<void>(`${P}/works/${encodeURIComponent(workId)}`, { method: 'DELETE' }),
  publish: (workId: string, plaza?: ListingOptions, accountScope?: string) =>
    requestJson<{ share_id: string; share_url: string; published_at: string }>(
      `${P}/works/${encodeURIComponent(workId)}/publish`,
      { method: 'POST', ...(plaza ? { body: JSON.stringify(plaza) } : {}) },
      { accountScope },
    ),
  gallery: () => requestJson<{ items: ShareSummary[] }>(`${P}/work-shares`),
  getShare: (shareId: string) =>
    requestJson<WorkShareDoc>(`${P}/work-shares/${encodeURIComponent(shareId)}`),
  fork: (shareId: string) =>
    requestJson<{ work_id: string; revision: number; forked_from_share: string }>(
      `${P}/work-shares/${encodeURIComponent(shareId)}/fork`,
      { method: 'POST' },
    ),
  unshare: (shareId: string) =>
    requestJson<void>(`${P}/work-shares/${encodeURIComponent(shareId)}`, { method: 'DELETE' }),
  sharesForWork: (workId: string, accountScope?: string) =>
    requestJson<{ shares: ShareSummary[] }>(
      `${P}/works/${encodeURIComponent(workId)}/shares`,
      undefined,
      { accountScope },
    ),
};
