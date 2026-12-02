import {useQuery} from '@tanstack/react-query';
import {lazy,Suspense,useEffect,useLayoutEffect,useRef,useState} from 'react';
import {errorMessage} from '@/api/client';
import {createBlankMaterial,getDeckTemplatePreview,getDeckTemplates,type DeckTemplate} from '@/api/documents';
import {fetchSession} from '@/api/hooks';
import {presetTheme} from '@/document/themes';
import type {DeckTheme,ScenePage} from '@/document/types';
import {useAccountScope} from '@/state/accountSession';
import {readSpacePreferences} from '@/state/spacePreferences';
import styles from './NewDeckModal.module.css';

const ScenePageView=lazy(()=>import('./ScenePageView').then(module=>({default:module.ScenePageView})));
type Ratio=DeckTheme['aspect_ratio'];
const RATIOS:Ratio[]=['16:9','4:3'];
const pageNumber=(number:number)=>String(number).padStart(2,'0');

function ScaledPage({page,theme,total,interactive=false}:{page:ScenePage;theme:DeckTheme;total:number;interactive?:boolean}){
  const host=useRef<HTMLDivElement>(null);
  const [scale,setScale]=useState(0);
  useLayoutEffect(()=>{
    const element=host.current;
    if(!element)return;
    const resize=()=>setScale(Math.min(element.clientWidth/page.width,element.clientHeight/page.height));
    resize();
    const observer=new ResizeObserver(resize);
    observer.observe(element);
    return ()=>observer.disconnect();
  },[page.width,page.height]);
  return <div ref={host} className={styles.sceneHost}>
    {scale>0&&<div className={styles.scene} style={{width:page.width*scale,height:page.height*scale,background:theme.palette.background}}>
      <Suspense fallback={null}>
        <ScenePageView key={`${theme.id}:${page.id}`} page={page} scale={scale} presentVectors={interactive}
          master={{theme,index:page.page_no,total}}/>
      </Suspense>
    </div>}
  </div>;
}

function TemplateCard({template,selected,recommended,busy,onSelect}:{
  template:DeckTemplate;selected:boolean;recommended:boolean;busy:boolean;onSelect:()=>void;
}){
  const [hovered,setHovered]=useState(false);
  const [index,setIndex]=useState(0);
  const {pages,theme}=template.preview;
  useEffect(()=>{
    if(!hovered||busy||pages.length<2)return;
    const motion=window.matchMedia('(prefers-reduced-motion: reduce)');
    if(motion.matches)return;
    const timer=window.setInterval(()=>{
      if(!motion.matches)setIndex(current=>(current+1)%pages.length);
    },1400);
    return ()=>window.clearInterval(timer);
  },[hovered,busy,pages.length]);
  const page=pages[hovered?index:0]!;
  return <button type="button" className={styles.card} aria-pressed={selected} disabled={busy} onClick={onSelect}
    onMouseEnter={()=>setHovered(true)} onMouseLeave={()=>{setHovered(false);setIndex(0);}}>
    <div className={styles.thumbnail} aria-hidden="true">
      <ScaledPage page={page.page} theme={theme} total={template.page_count}/>
      {recommended&&<span className={styles.recommended}>推荐</span>}
    </div>
    <div className={styles.cardText}>
      <strong>{template.name}</strong>
      <span className={styles.cardDescription}>{template.description}</span>
      <span className={styles.meta}>{template.page_count} 页{template.interactive_count>0&&<em> · 含互动</em>}{recommended&&<span className={styles.srOnly}> · 推荐</span>}</span>
    </div>
  </button>;
}

export function NewDeckModal({onClose,onCreated}:{onClose:()=>void;onCreated:(id:string)=>void}){
  const preferences=readSpacePreferences(useAccountScope());
  const dialog=useRef<HTMLDialogElement>(null);
  const pending=useRef(false);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [title,setTitle]=useState('');
  const [ratio,setRatio]=useState<Ratio>(preferences.defaultRatio);
  const [selection,setSelection]=useState<{id:string;theme?:string}>();
  const [pageIndex,setPageIndex]=useState(0);
  const [category,setCategory]=useState('');
  const [search,setSearch]=useState('');
  const catalog=useQuery({queryKey:['deck-template-catalog'],queryFn:({signal})=>getDeckTemplates(signal),staleTime:Infinity});
  const selected=catalog.data?.templates.find(item=>item.id===(selection?.id??catalog.data.recommended));
  const theme=selection?.theme??(selected?.id==='blank'&&selected.themes.includes(preferences.defaultPptTheme)
    ? preferences.defaultPptTheme : selected?.themes[0]);
  const defaultPreview=selected?.preview;
  const matchesDefault=ratio===defaultPreview?.theme.aspect_ratio&&theme===defaultPreview.theme.id;
  const preview=useQuery({
    queryKey:['deck-template-preview',selected?.id,ratio,theme],
    queryFn:({signal})=>getDeckTemplatePreview(selected!.id,ratio,theme!,signal),
    enabled:!!selected&&!!theme, staleTime:Infinity,
    initialData:matchesDefault&&defaultPreview.pages.length===selected?.page_count?defaultPreview:undefined,
  });
  const pages=preview.data?.pages??(matchesDefault?defaultPreview.pages:[]);
  const item=pages[pageIndex];
  const activeTheme=preview.data?.theme??(matchesDefault?defaultPreview.theme:undefined);
  const needle=search.trim().toLowerCase();
  const results=catalog.data?.templates.filter(item=>(!category||item.category===category)&&
    (!needle||[item.name,item.title,item.description,item.use_case].some(text=>text.toLowerCase().includes(needle))));
  useEffect(()=>{dialog.current?.showModal();},[]);

  async function create(){
    if(pending.current||!selected||!theme)return;
    pending.current=true;
    setBusy(true);setError('');
    try{
      await fetchSession();
      const deck=await createBlankMaterial({title:title.trim()||selected.title,aspect_ratio:ratio,
        template_id:selected.id,theme_id:theme});
      onCreated(deck.material_id);
    }catch(error){
      setError(errorMessage(error));
    }finally{
      pending.current=false;setBusy(false);
    }
  }

  return <dialog ref={dialog} className={styles.dialog} aria-labelledby="new-deck-title"
    onCancel={event=>{event.preventDefault();if(!pending.current)onClose();}}>
    <header className={styles.header}>
      <div><p className={styles.eyebrow}>通文册 / 模板样册</p><h2 id="new-deck-title">新建课件</h2></div>
      <button type="button" className={styles.close} disabled={busy} aria-label="关闭" onClick={onClose} autoFocus>×</button>
    </header>
    <div className={styles.workspace}>
      <section className={styles.library} aria-label="模板库">
        <div className={styles.sectionLabel}><span>01 / 选择模板</span>
          {results&&<span className={styles.count}>{results.length} 款</span>}</div>
        <input type="search" aria-label="搜索模板" placeholder="搜索讲义、实验、答辩…" value={search} disabled={busy}
          onChange={event=>setSearch(event.target.value)}/>
        {catalog.data&&<div className={styles.filters} aria-label="模板分类" role="group">
          {[['','全部'],...Object.entries(catalog.data.categories)].map(([id,label])=>
            <button type="button" key={id} aria-pressed={category===id} disabled={busy}
              onClick={()=>setCategory(id??'')}>{label}</button>)}
        </div>}
        {catalog.isPending?<p className={styles.message} role="status">正在打开模板样册…</p>:
          catalog.isError?<div className={styles.message} role="alert">无法连接模板服务：后端更新后需重启（本地运行 .\start-dev.ps1 -Restart）。
            <button type="button" onClick={()=>void catalog.refetch()}>重试</button></div>:
          results?.length?<div className={styles.cards}>
            {results.map(template=><TemplateCard key={template.id} template={template} selected={selected?.id===template.id}
              busy={busy} recommended={catalog.data?.recommended===template.id} onSelect={()=>{
                if(template.id!==selected?.id){setSelection({id:template.id});setPageIndex(0);setError('');}
              }}/>)}
          </div>:<p className={styles.message}>没有匹配的模板，试试别的关键词或分类。</p>}
      </section>
      <section className={styles.detail} aria-label="模板预览">
        <div className={styles.sectionLabel}><span>02 / 预览与设置</span><span className={styles.count}>{ratio}</span></div>
        {selected?<article className={styles.specimen}>
          <div className={styles.specimenHead}>
            <div><h3>{selected.name}</h3><p>{selected.description}</p></div>
            <div className={styles.specimenMeta}>
              <span>{selected.page_count} 页</span>
              {selected.interactive_count>0&&<span className={styles.live}><i/>{selected.interactive_count} 页互动</span>}
            </div>
          </div>
          <div className={styles.stage} aria-busy={preview.isPending&&!item}>
            {item&&activeTheme
              ? <ScaledPage key={`${selected.id}:${ratio}:${activeTheme.id}:${pageIndex}`} page={item.page}
                theme={activeTheme} total={selected.page_count} interactive={item.interactive}/>
              : preview.isError?<div className={styles.message} role="alert">预览暂不可用。
                <button type="button" onClick={()=>void preview.refetch()}>重试</button></div>
              : <span className={styles.message} role="status">正在渲染示例页面…</span>}
          </div>
          <div className={styles.timeline}>
            <div className={styles.pageButtons} role="group" aria-label="预览页码">
              {pages.map((entry,index)=><button type="button" key={entry.page.page_no} aria-current={index===pageIndex?'page':undefined}
                aria-label={`${pageNumber(index+1)} ${entry.label}${entry.interactive?' · 互动':''}`} title={entry.label}
                disabled={busy} className={entry.interactive?styles.interactivePage:undefined}
                onClick={()=>setPageIndex(index)}>{pageNumber(index+1)}</button>)}
            </div>
            <span className={styles.previewLabel} aria-live="polite">
              {item?.label}{item?.interactive&&<small> · 可试玩</small>}
            </span>
          </div>
          <form id="new-deck-form" className={styles.settings} onSubmit={event=>{event.preventDefault();void create();}}>
            <p className={styles.useCase}><span>适用场景</span> {selected.use_case}</p>
            <fieldset disabled={busy}>
              <legend>配色方案</legend>
              <div className={styles.swatches}>
                {selected.themes.map(id=>{
                  const swatch=presetTheme(id,ratio);
                  if(!swatch)return null;
                  const {background,primary,accent}=swatch.palette;
                  return <button type="button" key={id} aria-pressed={theme===id}
                    onClick={()=>setSelection({id:selected.id,theme:id})}>
                    <span className={styles.colors} aria-hidden="true">{[background,primary,accent].map(color=>
                      <i key={color} style={{backgroundColor:color}}/>)}</span>{swatch.name}
                  </button>;
                })}
              </div>
            </fieldset>
            <div className={styles.fields}>
              <label>课件标题<input type="text" value={title} disabled={busy} maxLength={255} placeholder={selected.title}
                onChange={event=>setTitle(event.target.value)}/></label>
              <fieldset disabled={busy}><legend>画布比例</legend>
                <div className={styles.ratios}>{RATIOS.map(value=><button type="button" key={value} aria-pressed={ratio===value}
                  onClick={()=>setRatio(value)}><i data-ratio={value} aria-hidden="true"/>{value}</button>)}</div>
              </fieldset>
            </div>
          </form>
        </article>:<div className={styles.emptyStage} aria-hidden="true"/>}
      </section>
    </div>
    <footer className={styles.footer}>
      {error&&<p role="alert">{error}</p>}
      <button type="button" onClick={onClose} disabled={busy}>取消</button>
      <button type="submit" form="new-deck-form" disabled={busy||!selected||!theme}>
        {busy?'正在创建…':'用这个模板开始'}{!busy&&<span aria-hidden="true"> →</span>}
      </button>
    </footer>
  </dialog>;
}
