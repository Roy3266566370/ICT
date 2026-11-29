import {useMemo,useState} from 'react';
import {createPortal} from 'react-dom';
import {resolvePageTheme,type AddPageOptions} from '@/document/controller';
import {layoutNodes,SLIDE_LAYOUTS,type SlideLayout} from '@/document/layouts';
import {presetTheme,THEMES} from '@/document/themes';
import type {DeckTheme,ScenePage} from '@/document/types';
import {ScenePageView} from './ScenePageView';
import styles from './NewPageModal.module.css';

interface Props {
  width:number;
  height:number;
  currentTheme?:DeckTheme;
  onConfirm:(layout:SlideLayout,options:AddPageOptions)=>void;
  onClose:()=>void;
}

const PREVIEW_WIDTH=148;

export function NewPageModal({width,height,currentTheme,onConfirm,onClose}:Props){
  const aspectRatio:DeckTheme['aspect_ratio']=currentTheme?.aspect_ratio??(width/height<1.55?'4:3':'16:9');
  const initialThemeId=THEMES.some(([id])=>id===currentTheme?.id)?currentTheme!.id:THEMES[0][0];
  const [colorMode,setColorMode]=useState<'preset'|'custom'>('preset');
  const [presetId,setPresetId]=useState<string>(initialThemeId);
  const [customColor,setCustomColor]=useState<string>(currentTheme?.palette.background??'#FFFFFF');
  const [layout,setLayout]=useState<SlideLayout>('blank');

  const activeTheme=useMemo(()=>{
    if(colorMode==='preset'){
      return presetTheme(presetId,aspectRatio);
    }
    return resolvePageTheme(currentTheme,customColor);
  },[colorMode,presetId,aspectRatio,currentTheme,customColor]);

  const activeBackground=colorMode==='custom'?customColor:(activeTheme?.palette.background??'#FFFFFF');

  const submit=(selectedLayout:SlideLayout=layout)=>{
    if(colorMode==='custom'){
      onConfirm(selectedLayout,{backgroundColor:customColor});
      return;
    }
    onConfirm(selectedLayout,{theme:activeTheme});
  };

  const previewBasePage:ScenePage=useMemo(()=>({
    page_no:0,
    id:'p_preview',
    source_page_no:null,
    width,
    height,
    background_color:activeBackground,
    background_modified:true,
    nodes:[],
    modified:true,
    preparation:{status:'ready'},
  }),[width,height,activeBackground]);

  const previewHeight=Math.round((PREVIEW_WIDTH*height)/width);
  const previewScale=PREVIEW_WIDTH/width;

  return createPortal(
    <div className={styles.backdrop} onClick={onClose}>
      <section
        className={styles.panel}
        role="dialog"
        aria-modal="true"
        aria-label="新建页面"
        onClick={event=>event.stopPropagation()}
        onKeyDown={event=>{
          if(event.key==='Escape'){
            event.stopPropagation();
            onClose();
          }
        }}
      >
        <header className={styles.header}>
          <div>
            <h2>新建页面</h2>
            <p className={styles.subtitle}>选择本页的颜色与版式，仅作用于新建的页面。</p>
          </div>
          <button type="button" className={styles.closeBtn} aria-label="关闭" onClick={onClose}>×</button>
        </header>

        <div className={styles.section}>
          <div className={styles.sectionTitle}>选择页面颜色</div>
          <div className={styles.colorRow}>
            {THEMES.map(([id,name,bg,primary,accent])=>{
              const active=colorMode==='preset'&&presetId===id;
              return (
                <button
                  key={id}
                  type="button"
                  className={styles.colorCard}
                  aria-pressed={active}
                  onClick={()=>{
                    setColorMode('preset');
                    setPresetId(id);
                  }}
                >
                  <span className={styles.swatch} style={{background:bg}}>
                    <span className={styles.swatchBar} style={{background:primary}}/>
                    <span className={styles.swatchDot} style={{background:accent}}/>
                  </span>
                  <span className={styles.colorName}>{name}</span>
                </button>
              );
            })}
            <label
              className={`${styles.colorCard} ${styles.customCard}`}
              data-active={colorMode==='custom'}
            >
              <span className={styles.customSwatch} style={{background:customColor}}>
                <input
                  type="color"
                  aria-label="自定义页面颜色"
                  value={customColor}
                  onChange={event=>{
                    setCustomColor(event.target.value);
                    setColorMode('custom');
                  }}
                  onClick={()=>setColorMode('custom')}
                />
              </span>
              <span className={styles.colorName}>自定义颜色</span>
            </label>
          </div>
        </div>

        <div className={styles.section}>
          <div className={styles.sectionTitle}>选择页面版式（双击可直接新建）</div>
          <div className={styles.layoutGrid}>
            {SLIDE_LAYOUTS.map(([id,label])=>{
              const nodes=layoutNodes(previewBasePage,id,activeTheme);
              const previewPage:ScenePage={...previewBasePage,layout_id:id,nodes};
              return (
                <button
                  key={id}
                  type="button"
                  className={styles.layoutCard}
                  aria-pressed={layout===id}
                  onClick={()=>setLayout(id)}
                  onDoubleClick={()=>submit(id)}
                >
                  <span className={styles.thumbFrame} style={{width:PREVIEW_WIDTH,height:previewHeight}}>
                    <ScenePageView page={previewPage} scale={previewScale}/>
                  </span>
                  <span className={styles.layoutName}>{label}</span>
                </button>
              );
            })}
          </div>
        </div>

        <footer className={styles.footer}>
          <button type="button" className={styles.cancelBtn} onClick={onClose}>取消</button>
          <button type="button" className={styles.confirmBtn} autoFocus onClick={()=>submit()}>新建页面</button>
        </footer>
      </section>
    </div>,
    window.document.body,
  );
}
