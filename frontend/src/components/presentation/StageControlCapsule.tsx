import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { clampZoom } from '@/components/ui/zoom';
import { EditorIcon } from '@/components/editor/EditorIcons';
import { EditorPopover } from '@/components/editor/InsertPopovers';
import { ScenePageView } from '@/components/editor/ScenePageView';
import { pageDisplayUrl } from './pageUrls';
import type { ThumbnailRailItem } from './ThumbnailRail';
import styles from './StageControlCapsule.module.css';

const ZOOM_PRESETS = [0.5, 0.75, 1, 1.5, 2] as const;

export interface StageControlCapsuleProps {
  presenting: boolean;
  pages: ThumbnailRailItem[];
  currentIndex: number;
  onGo: (index: number) => void;
  zoomValue: number;
  isFit: boolean;
  fitValue: number;
  fitWidthValue: number;
  minZoom: number;
  maxZoom: number;
  onZoomChange: (next: number | 'fit', animate?: boolean) => void;
  materialId?: string;
  compact?: boolean;
  className?: string;
}

export function StageControlCapsule({
  presenting,
  pages,
  currentIndex,
  onGo,
  zoomValue,
  isFit,
  fitValue,
  fitWidthValue,
  minZoom,
  maxZoom,
  onZoomChange,
  materialId,
  compact = false,
  className = '',
}: StageControlCapsuleProps) {
  const totalPages = pages.length;
  const isMultiPage = totalPages > 1;
  const percent = Math.round(zoomValue * 100);
  const minPercent = Math.round(minZoom * 100);
  const maxPercent = Math.round(maxZoom * 100);
  const fitPercent = Math.round(fitValue * 100);
  const fitWidthPercent = Math.round(fitWidthValue * 100);
  const isFitWidthActive = !isFit && Math.abs(zoomValue - fitWidthValue) < 0.015;

  // 页码点击直输跳转
  const [editingPage, setEditingPage] = useState(false);
  const [pageDraft, setPageDraft] = useState(String(currentIndex + 1));
  const pageInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setPageDraft(String(currentIndex + 1));
  }, [currentIndex]);

  useEffect(() => {
    if (editingPage) {
      pageInputRef.current?.focus();
      pageInputRef.current?.select();
    }
  }, [editingPage]);

  const commitPageJump = useCallback(() => {
    const parsed = Number.parseInt(pageDraft.trim(), 10);
    setEditingPage(false);
    if (!Number.isFinite(parsed)) {
      setPageDraft(String(currentIndex + 1));
      return;
    }
    const clamped = Math.max(0, Math.min(totalPages - 1, parsed - 1));
    if (clamped !== currentIndex) {
      onGo(clamped);
    } else {
      setPageDraft(String(currentIndex + 1));
    }
  }, [currentIndex, onGo, pageDraft, totalPages]);

  const onPageKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      commitPageJump();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      setEditingPage(false);
      setPageDraft(String(currentIndex + 1));
    }
  };

  // 多页缩略图悬停预览弹层
  const navBtnRef = useRef<HTMLButtonElement>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewPos, setPreviewPos] = useState<{ left: number; bottom: number } | null>(null);
  const openTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);

  const clearPreviewTimers = useCallback(() => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  useEffect(() => () => clearPreviewTimers(), [clearPreviewTimers]);

  const schedulePreviewOpen = useCallback(() => {
    if (!isMultiPage || editingPage || presenting) return;
    clearPreviewTimers();
    openTimerRef.current = window.setTimeout(() => setPreviewOpen(true), 180);
  }, [clearPreviewTimers, editingPage, isMultiPage, presenting]);

  const schedulePreviewClose = useCallback(() => {
    clearPreviewTimers();
    closeTimerRef.current = window.setTimeout(() => setPreviewOpen(false), 220);
  }, [clearPreviewTimers]);

  useLayoutEffect(() => {
    if (!previewOpen || !navBtnRef.current) return;
    const updatePosition = () => {
      const rect = navBtnRef.current?.getBoundingClientRect();
      if (!rect) return;
      const width = previewRef.current?.offsetWidth ?? 380;
      const centerX = rect.left + rect.width / 2;
      const left = Math.max(12, Math.min(centerX - width / 2, window.innerWidth - width - 12));
      setPreviewPos({ left, bottom: window.innerHeight - rect.top + 10 });
    };
    updatePosition();
    window.addEventListener('resize', updatePosition);
    return () => window.removeEventListener('resize', updatePosition);
  }, [previewOpen, totalPages]);

  // 缩放预设与自定义菜单
  const zoomBtnRef = useRef<HTMLButtonElement>(null);
  const [zoomMenuOpen, setZoomMenuOpen] = useState(false);
  const [customZoom, setCustomZoom] = useState(String(percent));

  useEffect(() => {
    if (zoomMenuOpen) setCustomZoom(String(percent));
  }, [zoomMenuOpen, percent]);

  const applyCustomZoom = () => {
    const parsed = Number.parseFloat(customZoom.replace('%', '').trim());
    if (!Number.isFinite(parsed)) return;
    onZoomChange(clampZoom(parsed / 100, minZoom, maxZoom), true);
    setZoomMenuOpen(false);
  };

  // 快捷键弹层
  const helpBtnRef = useRef<HTMLButtonElement>(null);
  const [helpOpen, setHelpOpen] = useState(false);

  const stepDelta = (direction: -1 | 1) => {
    const delta = presenting ? direction * zoomValue * 0.1 : direction * 0.1;
    onZoomChange(clampZoom(Math.round((zoomValue + delta) * 100) / 100, minZoom, maxZoom), true);
  };

  return (
    <div
      className={`${styles.capsule} ${className}`}
      data-presenting={presenting || undefined}
      data-compact={compact || undefined}
      data-no-pan
      role="group"
      aria-label={presenting ? '演示缩放控制' : '翻页与缩放'}
    >
      {/* 翻页区（仅预览模式展示） */}
      {!presenting && (
        <div className={styles.navGroup} role="group" aria-label="页面导航">
          {isMultiPage ? (
            <>
              <button
                type="button"
                className={styles.iconBtn}
                disabled={currentIndex === 0}
                aria-label="上一页"
                title="上一页 (← / PageUp)"
                onClick={() => onGo(currentIndex - 1)}
              >
                <EditorIcon name="chevronLeft" />
              </button>
              {editingPage ? (
                <label className={styles.pageJumpBox} aria-label="输入页码后回车跳转">
                  <input
                    ref={pageInputRef}
                    type="text"
                    inputMode="numeric"
                    className={styles.pageJumpInput}
                    value={pageDraft}
                    onChange={event => setPageDraft(event.target.value.replace(/[^\d]/g, ''))}
                    onBlur={commitPageJump}
                    onKeyDown={onPageKeyDown}
                  />
                  <span className={styles.pageTotal}>/ {totalPages}</span>
                </label>
              ) : (
                <button
                  ref={navBtnRef}
                  type="button"
                  className={styles.pageIndicatorBtn}
                  title="点击输入页码跳转；悬停可预览全部页面"
                  onClick={() => {
                    clearPreviewTimers();
                    setPreviewOpen(false);
                    setPageDraft(String(currentIndex + 1));
                    setEditingPage(true);
                  }}
                  onMouseEnter={schedulePreviewOpen}
                  onMouseLeave={schedulePreviewClose}
                  onFocus={schedulePreviewOpen}
                  onBlur={schedulePreviewClose}
                >
                  <strong>{currentIndex + 1}</strong>
                  <span>/ {totalPages}</span>
                </button>
              )}
              <button
                type="button"
                className={styles.iconBtn}
                disabled={currentIndex >= totalPages - 1}
                aria-label="下一页"
                title="下一页 (→ / PageDown)"
                onClick={() => onGo(currentIndex + 1)}
              >
                <EditorIcon name="chevronRight" />
              </button>
            </>
          ) : (
            <span className={styles.singlePagePill} title="当前课件共 1 页">
              1 / 1
            </span>
          )}
        </div>
      )}

      {/* 自适应缩放区：− [悬停/聚焦展开滑杆] 81% ▾ + [适应图标] */}
      <div className={styles.zoomGroup} role="group" aria-label="画布缩放">
        <button
          type="button"
          className={styles.stepBtn}
          disabled={zoomValue <= minZoom + 0.0001}
          aria-label="缩小画布"
          title="缩小画布（Ctrl / ⌘ + 滚轮）"
          onClick={() => stepDelta(-1)}
        >
          −
        </button>
        <div className={styles.sliderReveal}>
          <input
            type="range"
            className={styles.zoomSlider}
            aria-label={presenting ? '演示缩放比例' : '自由缩放百分比'}
            aria-valuetext={`${percent}%`}
            title="拖动平滑调整缩放比例"
            min={minPercent}
            max={maxPercent}
            step={1}
            value={Math.min(maxPercent, Math.max(minPercent, percent))}
            onChange={event => onZoomChange(clampZoom(Number(event.target.value) / 100, minZoom, maxZoom), false)}
          />
        </div>
        <button
          ref={zoomBtnRef}
          type="button"
          className={styles.percentBtn}
          aria-haspopup="menu"
          aria-expanded={zoomMenuOpen}
          title="点击选择缩放预设或输入自定义比例"
          onClick={() => setZoomMenuOpen(open => !open)}
        >
          <span>{percent}%</span>
          <EditorIcon name="chevron" />
        </button>
        <button
          type="button"
          className={styles.stepBtn}
          disabled={zoomValue >= maxZoom - 0.0001}
          aria-label="放大画布"
          title="放大画布（Ctrl / ⌘ + 滚轮）"
          onClick={() => stepDelta(1)}
        >
          ＋
        </button>
        <button
          type="button"
          className={styles.fitBtn}
          aria-label="适应页面"
          aria-pressed={isFit}
          title={`适应页面（约 ${fitPercent}%）`}
          onClick={() => onZoomChange('fit', true)}
        >
          <EditorIcon name="fitScreen" />
        </button>
      </div>

      {/* 快捷键帮助图标（预览模式展示） */}
      {!presenting && (
        <div className={styles.helpGroup}>
          <button
            ref={helpBtnRef}
            type="button"
            className={styles.iconBtn}
            aria-label="键盘快捷键"
            aria-expanded={helpOpen}
            title="键盘快捷键"
            onClick={() => setHelpOpen(open => !open)}
          >
            <EditorIcon name="help" />
          </button>
        </div>
      )}

      {/* 缩放预设与自定义输入菜单 */}
      {zoomMenuOpen && (
        <EditorPopover anchor={zoomBtnRef} label="画布缩放菜单" above onClose={() => setZoomMenuOpen(false)}>
          <div className={styles.zoomMenu} role="menu">
            <form
              className={styles.zoomCustomForm}
              onSubmit={event => {
                event.preventDefault();
                applyCustomZoom();
              }}
            >
              <input
                type="text"
                inputMode="numeric"
                aria-label="自定义缩放百分比"
                placeholder={`${minPercent}-${maxPercent}`}
                value={customZoom}
                onChange={event => setCustomZoom(event.target.value.replace(/[^\d.]/g, ''))}
              />
              <span>%</span>
              <button type="submit">应用</button>
            </form>
            <div className={styles.menuDivider} />
            <button
              type="button"
              role="menuitemradio"
              aria-checked={isFit}
              className={styles.menuItem}
              onClick={() => {
                onZoomChange('fit', true);
                setZoomMenuOpen(false);
              }}
            >
              <span>适应页面</span>
              <small>{fitPercent}%</small>
            </button>
            <button
              type="button"
              role="menuitemradio"
              aria-checked={isFitWidthActive}
              className={styles.menuItem}
              onClick={() => {
                onZoomChange(clampZoom(fitWidthValue, minZoom, maxZoom), true);
                setZoomMenuOpen(false);
              }}
            >
              <span>适应宽度</span>
              <small>{fitWidthPercent}%</small>
            </button>
            <div className={styles.menuDivider} />
            {ZOOM_PRESETS.map(preset => {
              const presetPct = Math.round(preset * 100);
              const active = !isFit && Math.abs(zoomValue - preset) < 0.01;
              return (
                <button
                  key={presetPct}
                  type="button"
                  role="menuitemradio"
                  aria-checked={active}
                  className={styles.menuItem}
                  onClick={() => {
                    onZoomChange(clampZoom(preset, minZoom, maxZoom), true);
                    setZoomMenuOpen(false);
                  }}
                >
                  <span>{presetPct}%</span>
                  {active && <EditorIcon name="check" />}
                </button>
              );
            })}
          </div>
        </EditorPopover>
      )}

      {/* 快捷键弹层 */}
      {helpOpen && !presenting && (
        <EditorPopover anchor={helpBtnRef} label="键盘快捷键" above onClose={() => setHelpOpen(false)}>
          <div className={styles.shortcutPanel}>
            <strong>播放与预览快捷键</strong>
            <dl className={styles.shortcutHelp}>
              <div><dt>翻页</dt><dd><kbd>← / →</kbd> <kbd>PageUp / Down</kbd></dd></div>
              <div><dt>下一页</dt><dd><kbd>空格</kbd></dd></div>
              <div><dt>首尾页</dt><dd><kbd>Home / End</kbd></dd></div>
              <div><dt>缩放画布</dt><dd><kbd>Ctrl / ⌘ + 滚轮</kbd></dd></div>
              <div><dt>拖动页面</dt><dd><kbd>空白处左键 / 中键拖动</kbd></dd></div>
              <div><dt>撤销 / 重做参数</dt><dd><kbd>Ctrl+Z / Ctrl+Y</kbd></dd></div>
              {materialId && <div><dt>保存</dt><dd><kbd>Ctrl+S</kbd></dd></div>}
              <div><dt>关闭浮层 / 退出演示</dt><dd><kbd>Esc</kbd></dd></div>
              <div><dt>黑屏 / 白屏（演示）</dt><dd><kbd>B / W</kbd></dd></div>
              <div><dt>演示菜单（演示）</dt><dd><kbd>右键 / Shift+F10</kbd></dd></div>
            </dl>
          </div>
        </EditorPopover>
      )}

      {/* 多页悬停缩略图快跳弹层 */}
      {previewOpen && isMultiPage && !presenting && previewPos && createPortal(
        <div
          ref={previewRef}
          className={styles.pagePreviewPopover}
          style={{ left: previewPos.left, bottom: previewPos.bottom }}
          role="dialog"
          aria-label="快速跳转页面缩略图"
          onMouseEnter={clearPreviewTimers}
          onMouseLeave={schedulePreviewClose}
        >
          <div className={styles.pagePreviewHeader}>
            <span>快速跳转（共 {totalPages} 页）</span>
            <small>← / → 或 PageUp / PageDown</small>
          </div>
          <div className={styles.pagePreviewGrid}>
            {pages.map((item, ordinal) => {
              const active = ordinal === currentIndex;
              const imgUrl = pageDisplayUrl(item.imageUrl, item.bytes ?? undefined);
              const thumbScale = item.scene ? 104 / Math.max(1, item.scene.width) : 1;
              return (
                <button
                  key={item.pageNo}
                  type="button"
                  className={styles.previewCard}
                  aria-current={active ? 'page' : undefined}
                  onClick={() => {
                    onGo(ordinal);
                    setPreviewOpen(false);
                  }}
                >
                  <span className={styles.previewThumb} style={{ aspectRatio: item.aspectRatio }}>
                    {item.scene ? (
                      <span className={styles.previewThumbCanvas}>
                        <ScenePageView page={item.scene} scale={thumbScale} master={item.master} />
                      </span>
                    ) : imgUrl ? (
                      <img src={imgUrl} alt="" loading="lazy" draggable={false} />
                    ) : null}
                  </span>
                  <span className={styles.previewCardLabel}>
                    <b>{ordinal + 1}</b>
                    <span>{item.label || `第 ${ordinal + 1} 页`}</span>
                  </span>
                </button>
              );
            })}
          </div>
        </div>,
        window.document.body,
      )}
    </div>
  );
}
