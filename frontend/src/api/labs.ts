/** 定象坊 408 内核与手写墨迹识别的 HTTP 客户端。 */

import { requestJson } from './client';
import type { LabSubject } from '@/labs/types';

const P = '/api/v1';

export type InkNodeType = 'functionSource' | 'matrixSource' | 'latexNote';

export interface InkExtractResult {
  supported: boolean;
  reason?: string;
  latex?: string;
  expression?: string | null;
  matrix?: { a: number; b: number; c: number; d: number } | null;
  node_type?: InkNodeType;
  note?: string;
}

export async function extractInkFormula(input: {
  strokes: { points: [number, number][]; width?: number }[];
}): Promise<InkExtractResult> {
  return requestJson<InkExtractResult>(`${P}/workshop/ink-to-node`, {
    method: 'POST',
    body: JSON.stringify({ strokes: input.strokes }),
  });
}

export interface Lab408Evaluation {
  subject: LabSubject;
  subject_label: string;
  status: string;
  kind: string | null;
  title: string;
  answer: string;
  answer_value?: number | null;
  steps: { id: string; title: string; detail: string }[];
  limitations: string[];
  blocking: { id: string; question: string }[];
}

export async function evaluateLab408(input: { text: string; subject: LabSubject }): Promise<Lab408Evaluation> {
  return requestJson<Lab408Evaluation>(`${P}/labs/408/evaluate`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}
