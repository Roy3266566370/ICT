import {useLayoutEffect,useRef,type RefObject} from 'react';
import type {SceneNode,TextStyle} from '@/document/types';
import type {Box} from './canvasGestures';
import {ALIGN_ACTIONS,EditorIcon,type EditorIconName} from './EditorIcons';
import styles from './FreeDeckEditor.module.css';

interface Props {
  node:SceneNode|null;box:Box;scale:number;
  frame:RefObject<HTMLDivElement>;viewport:RefObject<HTMLDivElement>;
  unlockedCount:number;hasGroup:boolean;canMoveInside:boolean;painterActive:boolean;
  onStyle:(style:Partial<TextStyle>)=>void;
  onAlign:(mode:string)=>void;onDistribute:(axis:'h'|'v')=>void;onGroup:(ungroup:boolean)=>void;
  onCrop?:()=>void;onReplace?:()=>void;onDelete:()=>void;onDuplicate:()=>void;onPainter:(repeat:boolean)=>void;
  workshopActive?:boolean;onWorkshopToggle?:()=>void;onWorkshopFill?:()=>void;
}

export function FloatingFormatBar({node,box,scale,frame,viewport,unlockedCount,hasGroup,canMoveInside,painterActive,
  onStyle,onAlign,onDistribute,onGroup,onCrop,onReplace,onDelete,onDuplicate,onPainter,workshopActive,onWorkshopToggle,onWorkshopFill}:Props){
  const bar=useRef<HTMLDivElement>(null);
  useLayoutEffect(()=>{
    const toolbar=bar.current, slide=frame.current, view=viewport.current;
    if(!toolbar||!slide||!view)return;
    const position=()=>{
      const page=slide.getBoundingClientRect(), clip=view.getBoundingClientRect();
      const left=Math.max(page.left,clip.left)+4, right=Math.min(page.right,clip.right)-4;
      const top=Math.max(page.top,clip.top)+4, bottom=Math.min(page.bottom,clip.bottom)-4;
      toolbar.style.maxWidth=`${Math.max(0,right-left)}px`;
      const height=toolbar.offsetHeight, width=toolbar.offsetWidth;
      toolbar.style.visibility=right-left>=width&&bottom-top>=height?'visible':'hidden';
      const above=page.top+box.y*scale-height-9;
      const desiredY=above>=top?above:page.top+(box.y+box.height)*scale+9;
      const x=Math.max(left,Math.min(page.left+box.x*scale,right-width));
      const y=Math.max(top,Math.min(desiredY,bottom-height));
      toolbar.style.left=`${(x-page.left)/scale}px`;
      toolbar.style.top=`${(y-page.top)/scale}px`;
    };
    const observer=new ResizeObserver(position);
    observer.observe(view);observer.observe(toolbar);
    position();
    view.addEventListener('scroll',position);
    window.addEventListener('resize',position);
    return ()=>{observer.disconnect();view.removeEventListener('scroll',position);window.removeEventListener('resize',position);};
  },[box,scale,frame,viewport]);

  const iconButton=(icon:EditorIconName,label:string,onClick:()=>void)=>
    <button type="button" key={icon} aria-label={label} title={label} onClick={onClick}><EditorIcon name={icon}/></button>;
  const text=node&&(node.type==='text'||node.type==='shape'&&!node.whole_group);
  return <div ref={bar} className={styles.formatBar} data-editor-control role="toolbar" aria-label="对象快捷格式"
    onPointerDown={event=>event.stopPropagation()} style={{transform:`scale(${1/scale})`}}>
    <div className={styles.formatGroup}>
      {text&&node&&<>
        {iconButton('smaller','快捷缩小字号',()=>onStyle({font_size:Math.max(1,(node.style.font_size??24)-2)}))}
        {iconButton('larger','快捷放大字号',()=>onStyle({font_size:Math.min(500,(node.style.font_size??24)+2)}))}
        {(['bold','italic','underline'] as const).map((key,index)=><button key={key} type="button"
          aria-label={['快捷加粗','快捷斜体','快捷下划线'][index]} title={['加粗','斜体','下划线'][index]}
          aria-pressed={!!node.style[key]} onClick={()=>onStyle({[key]:!node.style[key]})}><EditorIcon name={key}/></button>)}
        <input type="color" aria-label="快捷文字色" title="文字颜色" value={node.style.color?.startsWith('#')?node.style.color:'#18233d'}
          onChange={event=>onStyle({color:event.target.value})}/>
        <button type="button" aria-label="格式刷" title="格式刷，双击连续套用" aria-pressed={painterActive}
          onClick={()=>onPainter(false)} onDoubleClick={()=>onPainter(true)}><EditorIcon name="brush"/></button>
      </>}
      {node?.type==='image'&&<>
        {onCrop&&iconButton('crop','裁剪',onCrop)}
        {onReplace&&iconButton('replace','替换',onReplace)}
      </>}
      {node?.type==='shape'&&!text&&<input type="color" title="填充颜色" aria-label="快捷填充色"
        value={node.style.fill?.startsWith('#')?node.style.fill:'#e9e4ff'} onChange={event=>onStyle({fill:event.target.value})}/>}
      {unlockedCount>=2&&ALIGN_ACTIONS.slice(0,3).map(([id,label])=>iconButton(id,label,()=>onAlign(id)))}
      {unlockedCount>=3&&<>
        {iconButton('distributeH','横向等距',()=>onDistribute('h'))}
        {iconButton('distributeV','纵向等距',()=>onDistribute('v'))}
      </>}
      {(unlockedCount>=2||hasGroup)&&iconButton(hasGroup?'ungroup':'group',hasGroup?'取消组合':'组合',()=>onGroup(hasGroup))}
      {node?.type==='workshop_plugin'&&<>
        {onWorkshopToggle&&<button type="button" className={styles.insideAction} aria-pressed={!!workshopActive}
          onClick={onWorkshopToggle}><EditorIcon name="inside"/>{workshopActive?'退出内部操作':'操作内部实验'}</button>}
        {onWorkshopFill&&<button type="button" className={styles.insideAction}
          onClick={onWorkshopFill}><EditorIcon name="fillSlide"/>铺满幻灯片</button>}
      </>}
      {canMoveInside&&<button type="button" className={styles.insideAction} onClick={()=>onAlign('inside-slide')}><EditorIcon name="inside"/>移入幻灯片</button>}
    </div>
    <div className={styles.formatGroup}>
      {node&&iconButton('copy','快捷复制对象',onDuplicate)}
      {iconButton('trash','快捷删除对象',onDelete)}
    </div>
  </div>;
}
