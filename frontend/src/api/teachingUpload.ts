import { api, isMockMode, requestJson } from './client';
import type { UploadMaterialResponse } from './types';
import { selectWorkbenchUploadFile, WORKBENCH_UPLOAD_ACCEPT } from './teachingUploadRules';

export { selectWorkbenchUploadFile, WORKBENCH_UPLOAD_ACCEPT };

/** 首页上传弹窗与通文册入口共用：统一上传至横向动态 PPT 工作台。 */
export async function uploadTeachingMaterial(files: File[]): Promise<string> {
  const file = selectWorkbenchUploadFile(files);
  const material = await api.uploadMaterial(file);
  return `/materials/${material.material_id}/work?page=1`;
}

export async function openBuiltinTeachingSample(sampleId: string, mockFileName: string): Promise<string> {
  if (isMockMode()) return uploadTeachingMaterial([new File([], mockFileName)]);
  const material = await requestJson<UploadMaterialResponse>(
    `/api/v1/materials/builtin-samples/${encodeURIComponent(sampleId)}`,
    { method: 'POST' },
  );
  return `/materials/${material.material_id}/work?page=1`;
}
