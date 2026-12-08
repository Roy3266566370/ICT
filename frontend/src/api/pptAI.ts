/** PPT AI HTTP 客户端（独立于材料 ApiClient，便于按功能懒加载）。 */

import { ApiRequestError, requestJson, requestStream } from './client';
import type { PptAITask } from '@/ppt-ai/types';
import type {
  LearningContext,
  LearningPractice,
  LearningTaskStart,
} from '@/ppt-ai/learning/types';

const P = '/api/v1';
const materialPath = (id: string) => `${P}/materials/${encodeURIComponent(id)}`;

function post<T>(path: string, body: unknown): Promise<T> {
  return requestJson<T>(path, { method: 'POST', body: JSON.stringify(body) });
}

function getPptAiTask(materialId: string, taskId: string, signal?: AbortSignal): Promise<PptAITask> {
  return requestJson<PptAITask>(`${materialPath(materialId)}/ai-tasks/${encodeURIComponent(taskId)}`, signal ? {signal} : undefined);
}

export async function waitForPptAiTask(
  materialId: string,
  taskId: string,
  onUpdate?: (task: PptAITask) => void,
  timeoutMs = 360_000,
  signal?: AbortSignal,
): Promise<PptAITask> {
  const deadline = Date.now() + timeoutMs;
  let last: PptAITask | null = null;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const task = await getPptAiTask(materialId, taskId, signal);
    last = task;
    onUpdate?.(task);
    if (['succeeded', 'needs_review', 'failed', 'cancelled', 'superseded'].includes(task.status)) return task;
    await new Promise((resolve) => window.setTimeout(resolve, 900));
  }
  throw new Error(last?.error_message || '任务等待超时，可稍后在总览中查看状态');
}

export type { PageLabParam, PageLabPreset, PageLab } from '../ppt-ai/pageLabTypes';
import type { PageLab } from '../ppt-ai/pageLabTypes';

const pageLabPath = (materialId: string, pageNo: number) => `${materialPath(materialId)}/pages/${pageNo}/ai-lab`;

export function getPageLabStage(materialId: string, pageNo: number, signal: AbortSignal) {
  return requestJson<{ stage: number | null; message?: string }>(`${pageLabPath(materialId, pageNo)}?progress_only=true`, { signal });
}

export interface PageLabRevision {
  feedback: string;
  previous: Pick<PageLab, 'title' | 'summary' | 'program' | 'params' | 'timeline'>;
}

export function createPageLab(materialId: string, pageNo: number, force = false, revision?: PageLabRevision) {
  return post<{ lab: PageLab; cached: boolean }>(pageLabPath(materialId, pageNo), { force, revision });
}

export interface PageLabStreamHandlers {
  onProgress?: (info: { stage?: number; message?: string }) => void;
  onSkeleton?: (lab: PageLab) => void;
}

/** 流式生成按页实验：实时接收真实进度文字与配方骨架，404 自动回落非流式 createPageLab。 */
export async function createPageLabStream(
  materialId: string,
  pageNo: number,
  force = false,
  handlers: PageLabStreamHandlers = {},
  signal?: AbortSignal,
  revision?: PageLabRevision,
): Promise<{ lab: PageLab; cached: boolean }> {
  let response: Response;
  try {
    response = await requestStream(`${pageLabPath(materialId, pageNo)}/stream`, {
      method: 'POST',
      signal,
      body: JSON.stringify({ force, revision }),
    });
  } catch (error) {
    if (error instanceof ApiRequestError && error.status === 404) {
      return createPageLab(materialId, pageNo, force, revision);
    }
    throw error;
  }

  if (!response.body) {
    return createPageLab(materialId, pageNo, force, revision);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let finalResult: { lab: PageLab; cached: boolean } | null = null;
  let streamErr: string | null = null;

  const dispatchFrame = (rawFrame: string) => {
    const lines = rawFrame.split(/\r?\n/);
    let eventName = 'message';
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    if (!dataLines.length) return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(dataLines.join('\n')) as Record<string, unknown>;
    } catch {
      return;
    }
    if (eventName === 'progress') {
      handlers.onProgress?.({
        stage: typeof parsed.stage === 'number' ? parsed.stage : undefined,
        message: typeof parsed.message === 'string' ? parsed.message : undefined,
      });
    } else if (eventName === 'skeleton' && parsed.lab && typeof parsed.lab === 'object') {
      handlers.onSkeleton?.(parsed.lab as PageLab);
    } else if (eventName === 'done' && parsed.lab && typeof parsed.lab === 'object') {
      finalResult = { lab: parsed.lab as PageLab, cached: Boolean(parsed.cached) };
    } else if (eventName === 'error') {
      streamErr = typeof parsed.message === 'string' ? parsed.message : '实验生成失败';
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop() ?? '';
      for (const frame of frames) {
        if (frame.trim()) dispatchFrame(frame);
      }
      if (streamErr) throw new Error(streamErr);
    }
    buffer += decoder.decode();
    if (buffer.trim()) dispatchFrame(buffer);
    if (streamErr) throw new Error(streamErr);
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  }

  if (finalResult) return finalResult;
  throw new Error('实验生成流提前结束，请重试');
}

// ---------------------------------------------------------------------------
// 原页学习（ppt-learning.1）

export interface PageQuestionSuggestedItem {
  label: string;
  question: string;
  kind?: 'concept' | 'formula' | 'experiment' | 'visual' | string;
}

export interface PageQuestionContext {
  pages: Array<{ page_no: number; title: string; has_image: boolean }>;
  suggested_questions?: PageQuestionSuggestedItem[];
}

export interface PageQuestionCompareVariant {
  label: string;
  params: Record<string, number>;
}

export interface PageQuestionExperimentAction {
  node_id: string;
  type:
    | 'set_params'
    | 'adjust_params'
    | 'apply_preset'
    | 'set_time'
    | 'play'
    | 'pause'
    | 'compare'
    | 'focus'
    | 'reset';
  params?: Record<string, number>;
  deltas?: Record<string, number>;
  scales?: Record<string, number>;
  preset_id?: string;
  t?: number;
  compare_variants?: PageQuestionCompareVariant[];
  focus_target?: string;
  before?: Record<string, number>;
  after?: Record<string, number>;
  summary?: string;
}

export interface PageQuestionRejectedAction {
  node_id: string;
  type: string;
  reason: string;
  available?: string[];
}

export interface PageQuestionAnswer {
  answer: string;
  pages: number[];
  actions?: PageQuestionExperimentAction[];
  rejected_actions?: PageQuestionRejectedAction[];
  degraded_text_only?: boolean;
  cached?: boolean;
}

export interface PageQuestionExperimentInput {
  node_id: string;
  kind: 'workshop_plugin' | 'demo';
  title: string;
  template_kind?: string;
  params: Array<{ key: string; label: string; value: number; min?: number; max?: number; step?: number; unit?: string }>;
  presets: Array<{ id: string; label: string }>;
  has_timeline?: boolean;
  timeline_t?: number;
  playing?: boolean;
  focus_targets?: string[];
}

const pageQuestionPath = (id: string, pageNo: number) => `${materialPath(id)}/pages/${pageNo}/learning-qa`;

export function preparePageQuestion(id: string, pageNo: number, signal: AbortSignal) {
  return requestJson<PageQuestionContext>(pageQuestionPath(id, pageNo), { signal });
}

export function askPageQuestion(
  id: string,
  pageNo: number,
  question: string,
  history: Array<{ question: string; answer: string }>,
  signal: AbortSignal,
  experiments?: PageQuestionExperimentInput[],
  options?: { lastUserAction?: string; appliedLocalActions?: string[] },
) {
  const payload: Record<string, unknown> = { question, history };
  if (experiments && experiments.length > 0) payload.experiments = experiments;
  if (options?.lastUserAction) payload.last_user_action = options.lastUserAction;
  if (options?.appliedLocalActions?.length) payload.applied_local_actions = options.appliedLocalActions;
  return requestJson<PageQuestionAnswer>(pageQuestionPath(id, pageNo), {
    method: 'POST',
    signal,
    body: JSON.stringify(payload),
  });
}

export interface PageQuestionStreamHandlers {
  onActions?: (payload: {
    actions: PageQuestionExperimentAction[];
    rejected_actions: PageQuestionRejectedAction[];
  }) => void;
  onDelta?: (text: string) => void;
  onDone?: (answer: PageQuestionAnswer) => void;
}

/** 流式（SSE）本页问答：优先接收实验动作事件并逐块渲染讲解文本。 */
export async function askPageQuestionStream(
  id: string,
  pageNo: number,
  question: string,
  history: Array<{ question: string; answer: string }>,
  signal: AbortSignal,
  handlers: PageQuestionStreamHandlers,
  experiments?: PageQuestionExperimentInput[],
  options?: { lastUserAction?: string; appliedLocalActions?: string[] },
): Promise<PageQuestionAnswer> {
  const payload: Record<string, unknown> = { question, history };
  if (experiments && experiments.length > 0) payload.experiments = experiments;
  if (options?.lastUserAction) payload.last_user_action = options.lastUserAction;
  if (options?.appliedLocalActions?.length) payload.applied_local_actions = options.appliedLocalActions;

  let response: Response;
  try {
    response = await requestStream(`${pageQuestionPath(id, pageNo)}/stream`, {
      method: 'POST',
      signal,
      body: JSON.stringify(payload),
    });
  } catch (error) {
    // 兼容旧版未重启后端：当 /learning-qa/stream 返回 404 时，自动回落至非流式 POST /learning-qa
    if (error instanceof ApiRequestError && error.status === 404) {
      const legacyExperiments = experiments?.map(
        ({ playing: _playing, focus_targets: _focusTargets, ...rest }) => rest,
      );
      const fallback = await askPageQuestion(id, pageNo, question, history, signal, legacyExperiments);
      if (fallback.actions?.length || fallback.rejected_actions?.length) {
        handlers.onActions?.({
          actions: fallback.actions ?? [],
          rejected_actions: fallback.rejected_actions ?? [],
        });
      }
      if (fallback.answer) handlers.onDelta?.(fallback.answer);
      handlers.onDone?.(fallback);
      return fallback;
    }
    throw error;
  }

  if (!response.body) {
    throw new Error('浏览器不支持流式响应读取');
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let accumulated = '';
  let finalAnswer: PageQuestionAnswer | null = null;
  let streamErrorMessage: string | null = null;

  const dispatchFrame = (rawFrame: string) => {
    const lines = rawFrame.split(/\r?\n/);
    let eventName = 'message';
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    if (!dataLines.length) return;
    const rawData = dataLines.join('\n');
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(rawData) as Record<string, unknown>;
    } catch {
      return;
    }

    if (eventName === 'actions') {
      handlers.onActions?.({
        actions: Array.isArray(parsed.actions) ? (parsed.actions as PageQuestionExperimentAction[]) : [],
        rejected_actions: Array.isArray(parsed.rejected_actions)
          ? (parsed.rejected_actions as PageQuestionRejectedAction[])
          : [],
      });
    } else if (eventName === 'delta') {
      const piece = typeof parsed.text === 'string' ? parsed.text : '';
      if (piece) {
        accumulated += piece;
        handlers.onDelta?.(piece);
      }
    } else if (eventName === 'done') {
      const doneAnswer: PageQuestionAnswer = {
        answer: typeof parsed.answer === 'string' ? parsed.answer : accumulated,
        pages: Array.isArray(parsed.pages) ? (parsed.pages as number[]) : [],
        actions: Array.isArray(parsed.actions) ? (parsed.actions as PageQuestionExperimentAction[]) : [],
        rejected_actions: Array.isArray(parsed.rejected_actions)
          ? (parsed.rejected_actions as PageQuestionRejectedAction[])
          : [],
        degraded_text_only: Boolean(parsed.degraded_text_only),
        cached: Boolean(parsed.cached),
      };
      finalAnswer = doneAnswer;
      handlers.onDone?.(doneAnswer);
    } else if (eventName === 'error') {
      streamErrorMessage = typeof parsed.message === 'string' ? parsed.message : '本页问答流式服务异常';
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop() ?? '';
      for (const frame of frames) {
        if (frame.trim()) dispatchFrame(frame);
      }
      if (streamErrorMessage) {
        throw new Error(streamErrorMessage);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      dispatchFrame(buffer);
    }
    if (streamErrorMessage) {
      throw new Error(streamErrorMessage);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  }

  if (finalAnswer) return finalAnswer;
  return {
    answer: accumulated || '未能获取完整回答，请重试。',
    pages: [pageNo],
    actions: [],
    rejected_actions: [],
  };
}
// ---------------------------------------------------------------------------

export function prepareLearning(
  materialId: string,
  body: { expected_document_revision?: number; region_ids?: string[]; purpose?: string; operation_id: string },
): Promise<LearningTaskStart> {
  return post(`${materialPath(materialId)}/ai-learning/prepare`, body);
}

export function createLearningExplanation(
  materialId: string,
  body: { context: LearningContext; mode?: 'concept' | 'change'; operation_id: string },
): Promise<LearningTaskStart> {
  return post(`${materialPath(materialId)}/ai-learning/explanations`, body);
}

export function createLearningQuestion(
  materialId: string,
  body: {
    context: LearningContext;
    question: string;
    suggested_action?: 'explain' | 'run_experiment' | 'solve_target' | 'compare' | 'counterexample' | null;
    operation_id: string;
  },
): Promise<LearningTaskStart> {
  return post(`${materialPath(materialId)}/ai-learning/questions`, body);
}

export function executeLearningAction(
  materialId: string,
  actionId: string,
  body: { context: LearningContext; operation_id: string },
): Promise<LearningTaskStart> {
  return post(
    `${materialPath(materialId)}/ai-learning/actions/${encodeURIComponent(actionId)}/execute`,
    body,
  );
}

export function createLearningPractice(
  materialId: string,
  body: { context: LearningContext; title?: string; operation_id: string },
): Promise<LearningTaskStart> {
  return post(`${materialPath(materialId)}/ai-learning/practices`, body);
}

export function getLearningPractices(
  materialId: string,
  bundleId?: string,
): Promise<{ items: LearningPractice[]; count: number }> {
  const suffix = bundleId ? `?bundle_id=${encodeURIComponent(bundleId)}` : '';
  return requestJson(`${materialPath(materialId)}/ai-learning/practices${suffix}`);
}

export function getLearningHealth(
  materialId: string,
): Promise<{ pp_enabled: boolean; learning_enabled: boolean; material_id: string; checked_at: string }> {
  return requestJson(`${materialPath(materialId)}/ai-learning/health`);
}
