import { useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { EditorIcon } from '../editor/EditorIcons';
import styles from './DeckPlayer.module.css';

type Position = { x: number; y: number };

function keepInStage(dock: HTMLDivElement, { x, y }: Position): Position {
  const stage = dock.parentElement!;
  return {
    x: Math.max(6, Math.min(x, stage.clientWidth - dock.offsetWidth - 6)),
    y: Math.max(6, Math.min(y, stage.clientHeight - dock.offsetHeight - 6)),
  };
}

export function AnnotationDock({ children, settings }: { children: ReactNode; settings?: ReactNode }) {
  const dockRef = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pointerId: number; start: Position; origin: Position; moved: boolean }>();
  const [collapsed, setCollapsed] = useState(false);
  const [position, setPosition] = useState<Position>();

  useLayoutEffect(() => {
    const dock = dockRef.current!;
    const observer = new ResizeObserver(() => setPosition(current => {
      if (!current) return current;
      const next = keepInStage(dock, current);
      return next.x === current.x && next.y === current.y ? current : next;
    }));
    observer.observe(dock);
    observer.observe(dock.parentElement!);
    return () => observer.disconnect();
  }, []);

  function startDrag(event: PointerEvent<HTMLButtonElement>) {
    if (!event.isPrimary || event.button !== 0) return;
    const dock = dockRef.current!;
    const bounds = dock.getBoundingClientRect();
    const stage = dock.parentElement!.getBoundingClientRect();
    drag.current = {
      pointerId: event.pointerId,
      start: { x: event.clientX, y: event.clientY },
      origin: { x: bounds.left - stage.left, y: bounds.top - stage.top },
      moved: false,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function moveDrag(event: PointerEvent<HTMLButtonElement>) {
    const gesture = drag.current;
    if (!gesture || gesture.pointerId !== event.pointerId || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
    const dx = event.clientX - gesture.start.x;
    const dy = event.clientY - gesture.start.y;
    if (!gesture.moved && Math.hypot(dx, dy) < 5) return;
    gesture.moved = true;
    setPosition(keepInStage(dockRef.current!, { x: gesture.origin.x + dx, y: gesture.origin.y + dy }));
  }

  const toggleLabel = collapsed ? '展开板书工具栏' : '收起板书工具栏';
  return <div ref={dockRef} className={styles.annotateDock} role="toolbar" aria-label="课堂板书工具条" data-no-pan
    data-collapsed={collapsed || undefined}
    style={position && { left: position.x, top: position.y, transform: 'none' }}>
    <button type="button" className={styles.annotateHandle} aria-label={toggleLabel} aria-expanded={!collapsed}
      title={`拖动移动，点击${toggleLabel}`} onPointerDown={startDrag} onPointerMove={moveDrag}
      onClick={event => {
        if (event.detail === 0 || !drag.current?.moved) setCollapsed(value => !value);
      }}>
      <EditorIcon name={collapsed ? 'pen' : 'gripCollapse'}/>
    </button>
    {!collapsed && <>
      <div className={styles.annotationCommands}>{children}</div>
      {settings && <div className={styles.annotationSettings}>{settings}</div>}
    </>}
  </div>;
}
