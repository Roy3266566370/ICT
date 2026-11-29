import type {DeckTheme,SceneDocument,SceneNode,ScenePage,SceneRelation,NodePatch,NodeChange,PageMetadata,WorkshopPluginConfig} from './types.ts';
import {copyPage,diffDocuments,isDarkHex,patchNodes,patchPageMetadata,patchPageRelations,rebaseDocument,removePage,same} from './model.ts';
import {layoutNodes,type SlideLayout} from './layouts.ts';
export {diffDocuments,patchPageRelations,rebaseDocument} from './model.ts';

export interface AddPageOptions {
  /** 新建页使用的配色主题（仅作用于本页，不改写整册其他页面）。 */
  theme?: DeckTheme;
  /** 新建页的自定义纯色背景（优先级高于 theme.palette.background）。 */
  backgroundColor?: string;
}

/** 为自定义背景色构建高对比度配色，避免深底深字或浅底浅字。 */
export function resolvePageTheme(baseTheme: DeckTheme | undefined, backgroundColor?: string): DeckTheme | undefined {
  if (!backgroundColor) return baseTheme;
  const dark = isDarkHex(backgroundColor);
  const fonts = baseTheme?.fonts ?? { heading: 'Arial', body: 'Arial' };
  const aspect_ratio = baseTheme?.aspect_ratio ?? '16:9';
  if (baseTheme && isDarkHex(baseTheme.palette.background) === dark) {
    return { ...baseTheme, palette: { ...baseTheme.palette, background: backgroundColor } };
  }
  return {
    id: 'custom-page',
    name: '自定义颜色',
    aspect_ratio,
    palette: dark
      ? { background: backgroundColor, surface: '#222c44', primary: '#F4F7FF', secondary: '#9BB4E8', accent: '#FFC267', text: '#E8EEFA', muted: '#AAB7D1', border: '#3E4C6B' }
      : { background: backgroundColor, surface: '#FFFFFF', primary: '#233A63', secondary: '#526EA1', accent: '#A44929', text: '#263044', muted: '#69717D', border: '#D8DDE6' },
    fonts,
  };
}
interface Options {
  save:(revision:number,operationId:string,changes:NodeChange[])=>Promise<{revision:number}>;
  persist?:(base:SceneDocument,document:SceneDocument)=>void|Promise<void>;
  autosaveDelay?:number;
}
interface Snapshot {document:SceneDocument;dirty:boolean;saving:boolean;canUndo:boolean;canRedo:boolean;error:string;conflict:boolean;}
export class DocumentController {
  private base:SceneDocument;private current:SceneDocument;private past:SceneDocument[]=[];private future:SceneDocument[]=[];
  private key='';private lastAt=0;private timer:ReturnType<typeof setTimeout>|undefined;private maxTimer:ReturnType<typeof setTimeout>|undefined;
  private persistTimer:ReturnType<typeof setTimeout>|undefined;private persistPending=false;
  private listeners=new Set<()=>void>();private flight:Promise<boolean>|null=null;private error='';private conflict=false;private disposed=false;
  private state:Snapshot;private operation=0;private paused=false;private nextPageNo:number;
  private options:Options;
  constructor(document:SceneDocument,options:Options) {
    this.options=options;
    this.base=document;this.current=document;this.state={document,dirty:false,saving:false,canUndo:false,canRedo:false,error:'',conflict:false};
    this.nextPageNo=Math.max(0,...[...document.pages,...(document.archived_pages??[])].map(p=>p.page_no))+1;
  }
  getSnapshot=()=>this.state;
  subscribe=(listener:()=>void)=>{this.listeners.add(listener);return()=>this.listeners.delete(listener);};
  private emit(saving=this.state.saving) {
    this.state={document:this.current,dirty:!!diffDocuments(this.base,this.current).length,saving,canUndo:!!this.past.length,canRedo:!!this.future.length,error:this.error,conflict:this.conflict};
    if(!this.disposed)this.listeners.forEach(listener=>listener());
  }
  /** Local drafts are merged: rapid typing/dragging writes only the latest state. */
  private persist() {if(this.disposed)return;this.persistPending=true;clearTimeout(this.persistTimer);
    this.persistTimer=setTimeout(()=>this.flushPersist(),220);}
  private flushPersist() {
    clearTimeout(this.persistTimer);this.persistTimer=undefined;
    if(!this.persistPending||this.disposed)return;this.persistPending=false;
    try{void Promise.resolve(this.options.persist?.(this.base,this.current)).catch(()=>{this.error='本机草稿保存失败，请尽快同步到服务端';this.emit();});}
    catch{this.error='本机草稿保存失败，请尽快同步到服务端';this.emit();}
  }
  private schedule() {
    clearTimeout(this.timer);
    if(this.paused||this.conflict||this.disposed)return;
    this.timer=setTimeout(()=>void this.save(),this.options.autosaveDelay??700);
    if(!this.maxTimer)this.maxTimer=setTimeout(()=>{this.maxTimer=undefined;void this.save();},Math.max(2000,this.options.autosaveDelay??700));
  }
  setComposing(paused:boolean){this.paused=paused;if(paused){clearTimeout(this.timer);clearTimeout(this.maxTimer);this.maxTimer=undefined;}else this.schedule();}
  replace(next:SceneDocument,key='') {
    if(!diffDocuments(this.current,next).length&&!diffDocuments(next,this.current).length)return;
    const now=Date.now();
    if(!key||key!==this.key||now-this.lastAt>800||this.future.length)this.past=[...this.past,this.current].slice(-60);
    this.future=[];this.current={...next,revision:this.base.revision};this.key=key;this.lastAt=now;
    this.emit();this.persist();this.schedule();
  }
  patch(pageNo:number,ids:string[],patch:NodePatch,key=''){this.replace(patchNodes(this.current,pageNo,ids,patch),key);}
  cacheWorkshopPreview(pageNo:number,id:string,capture:WorkshopPluginConfig){
    const node=this.current.pages.find(page=>page.page_no===pageNo)?.nodes.find(item=>item.id===id);
    const current=node?.workshop_plugin;
    if(!current||node.deleted||node.hidden||node.locked||!capture.preview_data||capture.preview_data===current.preview_data)return;
    const next={...current,preview_data:capture.preview_data};
    if(!same(next,capture))return;
    this.current=patchNodes(this.current,pageNo,[id],{workshop_plugin:next});
    this.emit();this.persist();this.schedule();
  }
  patchRelations(pageNo:number,relations:SceneRelation[],key='page.relations'){this.replace(patchPageRelations(this.current,pageNo,relations),key);}
  add(pageNo:number,node:SceneNode){this.replace({...this.current,pages:this.current.pages.map(p=>p.page_no===pageNo?{...p,modified:true,nodes:[...p.nodes,node]}:p)});}
  private insertPage(afterPageNo:number,page:ScenePage){
    const pages=[...this.current.pages];
    const index=pages.findIndex(p=>p.page_no===afterPageNo);
    pages.splice(index<0?pages.length:index+1,0,page);
    this.replace({...this.current,pages,structure_modified:true});
    return page.page_no;
  }
  private allocatePageNo(){
    const pages=[...this.current.pages,...(this.current.archived_pages??[])];
    this.nextPageNo=Math.max(this.nextPageNo,Math.max(0,...pages.map(p=>p.page_no))+1);
    return this.nextPageNo++;
  }
  addPage(afterPageNo:number,layout:SlideLayout='blank',options?:AddPageOptions){
    const pageNo=this.allocatePageNo();
    const size=this.current.pages.find(p=>p.page_no===afterPageNo)??this.current.pages[0];
    const resolvedTheme=resolvePageTheme(options?.theme??this.current.theme,options?.backgroundColor);
    const backgroundColor=options?.backgroundColor??resolvedTheme?.palette.background;
    const page:ScenePage={page_no:pageNo,id:`p_${pageNo}`,width:size?.width??720,height:size?.height??405,
      source_page_no:null,modified:true,nodes:[],preparation:{status:'ready'},layout_id:layout,
      hide_master:layout==='cover'||layout==='section'};
    if(backgroundColor){
      page.background_color=backgroundColor;
      page.background_modified=true;
    }
    page.nodes=layoutNodes(page,layout,resolvedTheme);
    return this.insertPage(afterPageNo,page);
  }
  duplicatePage(pageNo:number){
    const page=this.current.pages.find(p=>p.page_no===pageNo);
    return page?this.insertPage(pageNo,copyPage(page,this.allocatePageNo())):pageNo;
  }
  deletePage(pageNo:number){this.replace(removePage(this.current,pageNo));}
  movePage(pageNo:number,targetIndex:number){
    const pages=[...this.current.pages];const from=pages.findIndex(p=>p.page_no===pageNo);
    if(from<0||!Number.isInteger(targetIndex)||from===targetIndex||targetIndex<0||targetIndex>=pages.length)return;
    const [page]=pages.splice(from,1);pages.splice(targetIndex,0,page!);
    this.replace({...this.current,pages,structure_modified:true});
  }
  patchPage(pageNo:number,patch:PageMetadata){this.replace(patchPageMetadata(this.current,pageNo,patch),`page.${pageNo}.${Object.keys(patch).join('.')}`);}
  private historySnapshot(next:SceneDocument):SceneDocument {
    const archives=new Map((this.current.archived_pages??[]).map(p=>[p.page_no,p]));
    for(const page of this.current.pages)if(!next.pages.some(p=>p.page_no===page.page_no))archives.set(page.page_no,page);
    for(const page of next.pages)archives.delete(page.page_no);
    return {...next,revision:this.base.revision,structure_modified:this.current.structure_modified||next.structure_modified,
      archived_pages:[...archives.values()]};
  }
  undo(){const previous=this.past.at(-1);if(!previous)return;this.past=this.past.slice(0,-1);this.future=[this.current,...this.future];this.current=this.historySnapshot(previous);this.key='';this.emit();this.persist();this.schedule();}
  redo(){const next=this.future[0];if(!next)return;this.future=this.future.slice(1);this.past=[...this.past,this.current];this.current=this.historySnapshot(next);this.key='';this.emit();this.persist();this.schedule();}
  save=async():Promise<boolean>=>{
    if(this.flight){await this.flight;return this.conflict||this.error?false:this.save();}
    clearTimeout(this.timer);clearTimeout(this.maxTimer);this.maxTimer=undefined;
    if(this.conflict)return false;
    this.flushPersist();
    const run=async()=>{
      this.error='';this.emit(true);
      try {
        while(true) {
          const captured=this.current;const changes=diffDocuments(this.base,captured);
          if(!changes.length)break;
          const id=`op_${Date.now()}_${++this.operation}_${Math.random().toString(36).slice(2,9)}`;
          const result=await this.options.save(this.base.revision,id,changes);
          const persistedPages=new Set([...this.base.pages,...(this.base.archived_pages??[])].map(p=>p.page_no));
          this.base={...captured,revision:result.revision,archived_pages:captured.archived_pages?.filter(p=>persistedPages.has(p.page_no))};
          this.current={...this.current,revision:result.revision};this.persist();this.emit(true);
        }
        return true;
      }catch(error){
        this.conflict=!!error&&typeof error==='object'&&'code' in error&&error.code==='VERSION_CONFLICT';
        this.error=error instanceof Error?error.message:'同步失败，本机修改已保留';this.persist();return false;
      }finally{this.emit(false);}
    };
    this.flight=run();const result=await this.flight;this.flight=null;return result;
  };
  recoverDraft(base:SceneDocument,draft:SceneDocument){
    const merged=rebaseDocument(base,draft,this.base);
    this.current=merged.document;this.conflict=merged.conflicts.length>0;
    this.error=this.conflict?'本机草稿与服务端修改了同一字段，请选择恢复方式':'';
    this.emit();this.persist();if(!this.conflict)this.schedule();
  }
  mergeServer(server:SceneDocument,overwrite=false){
    const merged=rebaseDocument(this.base,this.current,server);
    if(merged.conflicts.length&&!overwrite){this.conflict=true;this.error='检测到其他窗口的修改。本机草稿已保留';this.emit();return false;}
    // Old full-document history cannot be replayed across another editor's changes.
    this.past=[];this.future=[];this.key='';
    this.base=server;this.current={...merged.document,revision:server.revision};this.conflict=false;this.error='';this.emit();this.persist();this.schedule();return true;
  }
  loadServer(server:SceneDocument){this.base=server;this.current=server;this.past=[];this.future=[];this.error='';this.conflict=false;this.emit();this.persist();}
  updateAssets(document:SceneDocument){
    const merge=(doc:SceneDocument):SceneDocument=>({...doc,pages:doc.pages.map(page=>{
      const remote=document.pages.find(p=>p.page_no===page.page_no)??document.pages.find(p=>p.page_no===page.copy_from_page_no);
      if(!remote)return page;
      return {...page,preparation:remote.preparation,background_url:remote.background_url,nodes:page.nodes.map(node=>{
        const original=remote.nodes.find(n=>n.id===node.id);if(!original)return node;
        const before=this.base.pages.find(p=>p.page_no===page.page_no)?.nodes.find(n=>n.id===node.id);
        const style={...node.style};
        for(const key of Object.keys(original.style) as Array<keyof SceneNode['style']>)if(same(node.style[key],before?.style[key]))Object.assign(style,{[key]:original.style[key]});
        return {...node,image_url:original.image_url,background_url:original.background_url,
          image_frame:original.image_frame,image_scale:original.image_scale,image_size:original.image_size,
          background_frame:original.background_frame,background_scale:original.background_scale,background_size:original.background_size,
          word_wrap:original.word_wrap,base_style:original.base_style,style};
      })};
    })});
    const current=merge(this.current);this.past=this.past.map(merge);this.future=this.future.map(merge);this.base=merge(this.base);this.current=current;this.emit();
  }
  dispose(){this.flushPersist();this.disposed=true;clearTimeout(this.timer);clearTimeout(this.maxTimer);this.listeners.clear();}
}
