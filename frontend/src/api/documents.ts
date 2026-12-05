import {requestJson} from './client';
import type {DeckTheme,NodeChange,SceneDocument,ScenePage} from '@/document/types';

export interface DeckTemplatePreview {
  theme:DeckTheme;
  pages:{label:string;interactive:boolean;page:ScenePage}[];
}
export interface DeckTemplate {
  id:string; name:string; category:string; title:string; description:string; use_case:string; themes:string[];
  page_count:number; interactive_count:number; preview:DeckTemplatePreview;
}
export interface DeckTemplateCatalog {
  recommended:string; categories:Record<string,string>; templates:DeckTemplate[];
}
export const getDeckTemplates=(signal?:AbortSignal)=>
  requestJson<DeckTemplateCatalog>('/api/v1/materials/templates',{signal});
export const getDeckTemplatePreview=(id:string,ratio:DeckTheme['aspect_ratio'],theme:string,signal?:AbortSignal)=>
  requestJson<DeckTemplatePreview>(`/api/v1/materials/templates/${encodeURIComponent(id)}?${new URLSearchParams({
    aspect_ratio:ratio,theme_id:theme,
  })}`,{signal});

export const createBlankMaterial=(body:{title:string;aspect_ratio:'16:9'|'4:3';template_id:string;theme_id?:string})=>
  requestJson<{material_id:string;title:string;page_count:number}>('/api/v1/materials/blank',{method:'POST',body:JSON.stringify(body)});
export const renameMaterial=(id:string,title:string)=>requestJson<{title:string}>(`/api/v1/materials/${encodeURIComponent(id)}`,{
  method:'PATCH',body:JSON.stringify({title}),
});
export const getDocument=(id:string,signal?:AbortSignal)=>
  requestJson<SceneDocument>(`/api/v1/materials/${encodeURIComponent(id)}/document`,{signal});

export const getMaterialRenders=(id:string,signal?:AbortSignal)=>
  requestJson<{engine:string|null;pages:{page_no:number;image_url:string}[]}>(
    `/api/v1/materials/${encodeURIComponent(id)}/renders`,{signal});
export const createSceneDiagram=(id:string,page:number,text:string,ai=false)=>requestJson<{diagram:import('@/living/diagram').DiagramDoc}>(
  `/api/v1/materials/${encodeURIComponent(id)}/document/pages/${page}/diagram`,{method:'POST',body:JSON.stringify({text,ai})});
export const getDocumentCapabilities=(id:string)=>requestJson<{free_editing:boolean;engine:string;reason:string|null}>(
  `/api/v1/materials/${encodeURIComponent(id)}/document/capabilities`);
export const patchDocument=(id:string,revision:number,operation:string,changes:NodeChange[])=>
  requestJson<{revision:number}>(`/api/v1/materials/${encodeURIComponent(id)}/document`,{method:'PATCH',body:JSON.stringify({expected_revision:revision,operation_id:operation,changes})});
export const prepareDocumentPage=(id:string,page:number)=>requestJson<{status:string}>(`/api/v1/materials/${encodeURIComponent(id)}/document/pages/${page}/prepare`,{method:'POST'});
export const reinteractDocumentPage=(id:string,page:number,revision:number)=>requestJson<{revision:number;page_no:number;refreshed_user_interactions:number;reinteraction_revision:number}>(
  `/api/v1/materials/${encodeURIComponent(id)}/document/pages/${page}/reinteract`,
  {method:'POST',body:JSON.stringify({expected_revision:revision})});

export async function ensureDocumentPagesReady(id: string, initial: SceneDocument, numbers: number[]): Promise<SceneDocument> {
  let document = initial;
  const pending = initial.pages.filter(page => numbers.includes(page.page_no) && page.preparation?.status !== 'ready');
  if (!pending.length) return document;
  await Promise.all(pending.map(page => prepareDocumentPage(id, page.page_no)));
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    await new Promise(resolve => window.setTimeout(resolve, 1200));
    document = await getDocument(id);
    const selected = document.pages.filter(page => numbers.includes(page.page_no));
    const failed = selected.find(page => page.preparation?.status === 'failed'
      || (page.preparation?.status === 'unprepared' && (page.preparation.errors?.length ?? 0) > 0));
    if (failed) throw new Error(`第 ${failed.page_no} 页对象准备失败，请进入自由编辑重试。`);
    if (selected.every(page => page.preparation?.status === 'ready')) return document;
  }
  throw new Error('页面对象准备耗时较长，请稍后重试。');
}
