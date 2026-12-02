import { useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { SHAPE_CATALOG, type SceneShape } from '@/document/shapeCatalog';
import { EditorIcon } from './EditorIcons';
import styles from './InsertPopovers.module.css';

export function EditorPopover({ anchor, label, onClose, above = false, children }: {
  anchor: RefObject<HTMLButtonElement>; label: string; onClose: () => void; above?: boolean; children: ReactNode;
}) {
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const button = anchor.current;
    const element = panel.current;
    if (!button || !element) return;
    const position = () => {
      const rect = button.getBoundingClientRect();
      const height = element.offsetHeight;
      const y = above ? rect.top - height - 6 : rect.bottom + 6;
      element.style.left = `${Math.max(8, Math.min(rect.left, innerWidth - element.offsetWidth - 8))}px`;
      element.style.top = `${Math.max(8, Math.min(y, innerHeight - height - 8))}px`;
    };
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !button.contains(event.target) && !element.contains(event.target)) onClose();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
      button.focus();
    };
    const observer = new ResizeObserver(position);
    observer.observe(element);
    position();
    if (!element.contains(document.activeElement)) element.querySelector<HTMLElement>('button,textarea')?.focus({preventScroll:true});
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position, true);
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', escape, true);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', position, true);
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('keydown', escape, true);
    };
  }, [above, anchor, onClose]);
  return createPortal(<div ref={panel} className={styles.popover} role="region" aria-label={label}>{children}</div>, document.body);
}

export function ShapeInsertPopover({ onShape, onVector }: { onShape: (shape: SceneShape) => void; onVector: (arrow: boolean) => void }) {
  return <>
    <div className={styles.lines}>
      <button type="button" onClick={() => onVector(false)}><EditorIcon name="line"/>直线</button>
      <button type="button" onClick={() => onVector(true)}><EditorIcon name="arrow"/>箭头</button>
    </div>
    <div className={styles.shapes}>
      {SHAPE_CATALOG.map(shape => <button type="button" key={shape.id} title={shape.label} aria-label={shape.label} onClick={() => onShape(shape.id)}>
        <svg width="25" height="25" viewBox="-5 -5 110 110" aria-hidden="true">
          <path d={shape.path} fill={'open' in shape ? 'none' : '#e7e1fa'} stroke="currentColor" strokeWidth={5} strokeLinejoin="round"/>
        </svg><span>{shape.label}</span>
      </button>)}
    </div>
  </>;
}

export function DataInsertPopover({ onInsert }: { onInsert: (type: 'table' | 'chart') => void }) {
  return <div className={styles.data}>{([
    ['table','插入表格','可编辑行列与配色'],['chart','插入图表','柱状、折线、饼图等'],
  ] as const).map(([type, label, description]) => <button type="button" key={type} aria-label={label} onClick={() => onInsert(type)}>
    <EditorIcon name={type}/><span><strong>{label}</strong><small>{description}</small></span>
  </button>)}</div>;
}

export function ShortcutHelp(){
  const shortcuts = [
    ['框选对象','拖动空白处'],['增减选','Shift + 点击'],['暂停吸附','Alt'],
    ['平移画布','空格 / 鼠标中键'],['页面栏显示/隐藏','Ctrl+B'],
    ['切换上一页 / 下一页','PageUp / PageDown'],['撤销 / 重做','Ctrl+Z / Ctrl+Shift+Z'],
    ['组合 / 取消组合','Ctrl+G / Ctrl+Shift+G'],['删除对象','Delete'],['缩放画布','Ctrl + 滚轮'],
  ];
  return <div className={styles.help}><strong>编辑快捷键</strong>
    <dl>{shortcuts.map(([label,key])=><div key={label}><dt>{label}</dt><dd><kbd>{key}</kbd></dd></div>)}</dl>
  </div>;
}
