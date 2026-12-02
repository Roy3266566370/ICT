import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import type { DeckTheme, ScenePage } from '@/document/types';
import { clampZoom } from '@/components/ui/zoom';
import { EditorIcon } from './EditorIcons';
import { EditorPopover, ShortcutHelp } from './InsertPopovers';
import { ScenePageView } from './ScenePageView';
import styles from './EditorFooterBar.module.css';

const ZOOM_MIN = 0.25;
const ZOOM_MAX = 4;
const ZOOM_STEP = 0.1;
const ZOOM_PRESETS = [0.5, 0.75, 1, 1.5, 2] as const;

export interface EditorSaveStatus {
  online: boolean;
  dirty: boolean;
  saving: boolean;
  conflict: boolean;
  error: string;
}

interface SourceMeta {
  image_url?: string | null;
  title?: string;
}

export interface EditorFooterBarProps {
  pages: ScenePage[];
  theme?: DeckTheme;
  pageIndex: number;
  page: ScenePage;
  sourceFor: (candidate: ScenePage) => SourceMeta | undefined;
  onSelectPage: (pageNo: number) => void;
  railOpen: boolean;
  onToggleRail: () => void;
  reference: boolean;
  hasSourceImage: boolean;
  onToggleReference: () => void;
  inspectorOpen: boolean;
  onToggleInspector: () => void;
  selectedCount: number;
  panMode: boolean;
  onTogglePanMode: () => void;
  zoom: number | 'fit';
  fitValue: number;
  fitWidthValue: number;
  onZoomChange: (value: number | 'fit', animate?: boolean) => void;
  saveStatus: EditorSaveStatus;
  onSaveNow: () => void;
  helpOpen: boolean;
  helpButtonRef: RefObject<HTMLButtonElement>;
  onToggleHelp: () => void;
  onCloseHelp: () => void;
}

function formatSlideDimensions(width: number, height: number): string {
  const w = Math.round(width);
  const h = Math.round(height);
  if (!w || !h) return '';
  const ratio = w / h;
  let aspect = '';
  if (Math.abs(ratio - 16 / 9) < 0.04) aspect = '16:9';
  else if (Math.abs(ratio - 4 / 3) < 0.04) aspect = '4:3';
  else if (Math.abs(ratio - 16 / 10) < 0.04) aspect = '16:10';
  else if (Math.abs(ratio - 1) < 0.04) aspect = '1:1';
  return aspect ? `${aspect} · ${w}×${h}` : `${w}×${h}`;
}

export function EditorFooterBar({
  pages,
  theme,
  pageIndex,
  page,
  sourceFor,
  onSelectPage,
  railOpen,
  onToggleRail,
  reference,
  hasSourceImage,
  onToggleReference,
  inspectorOpen,
  onToggleInspector,
  selectedCount,
  panMode,
  onTogglePanMode,
  zoom,
  fitValue,
  fitWidthValue,
  onZoomChange,
  saveStatus,
  onSaveNow,
  helpOpen,
  helpButtonRef,
  onToggleHelp,
  onCloseHelp,
}: EditorFooterBarProps) {
  const totalPages = pages.length;
  const isMultiPage = totalPages > 1;
  const effectiveZoom = zoom === 'fit' ? fitValue : zoom;
  const percent = Math.round(effectiveZoom * 100);
  const minPercent = Math.round(ZOOM_MIN * 100);
  const maxPercent = Math.round(ZOOM_MAX * 100);
  const fitPercent = Math.round(fitValue * 100);
  const fitWidthPercent = Math.round(fitWidthValue * 100);
  const dimensionsText = useMemo(
    () => formatSlideDimensions(page.width, page.height),
    [page.width, page.height],
  );

  // 页码直接输入跳转
  const [editingPage, setEditingPage] = useState(false);
  const [pageDraft, setPageDraft] = useState(String(pageIndex + 1));
  const pageInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setPageDraft(String(pageIndex + 1));
  }, [pageIndex]);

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
      setPageDraft(String(pageIndex + 1));
      return;
    }
    const clampedIndex = Math.max(0, Math.min(totalPages - 1, parsed - 1));
    const target = pages[clampedIndex];
    if (target && target.page_no !== page.page_no) {
      onSelectPage(target.page_no);
    } else {
      setPageDraft(String(pageIndex + 1));
    }
  }, [onSelectPage, page.page_no, pageDraft, pageIndex, pages, totalPages]);

  const onPageInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      commitPageJump();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      setEditingPage(false);
      setPageDraft(String(pageIndex + 1));
    }
  };

  // 多页缩略图悬停预览弹层
  const navIndicatorRef = useRef<HTMLButtonElement>(null);
  const previewPanelRef = useRef<HTMLDivElement>(null);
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
    if (!isMultiPage || editingPage) return;
    clearPreviewTimers();
    openTimerRef.current = window.setTimeout(() => setPreviewOpen(true), 180);
  }, [clearPreviewTimers, editingPage, isMultiPage]);

  const schedulePreviewClose = useCallback(() => {
    clearPreviewTimers();
    closeTimerRef.current = window.setTimeout(() => setPreviewOpen(false), 220);
  }, [clearPreviewTimers]);

  useLayoutEffect(() => {
    if (!previewOpen || !navIndicatorRef.current) return;
    const updatePosition = () => {
      const rect = navIndicatorRef.current?.getBoundingClientRect();
      if (!rect) return;
      const panelWidth = previewPanelRef.current?.offsetWidth ?? 360;
      const centerX = rect.left + rect.width / 2;
      const left = Math.max(12, Math.min(centerX - panelWidth / 2, window.innerWidth - panelWidth - 12));
      setPreviewPos({ left, bottom: window.innerHeight - rect.top + 8 });
    };
    updatePosition();
    window.addEventListener('resize', updatePosition);
    return () => window.removeEventListener('resize', updatePosition);
  }, [previewOpen, totalPages]);

  // 缩放菜单 & 自定义缩放输入
  const zoomMenuButtonRef = useRef<HTMLButtonElement>(null);
  const [zoomMenuOpen, setZoomMenuOpen] = useState(false);
  const [customZoomText, setCustomZoomText] = useState(String(percent));

  useEffect(() => {
    if (zoomMenuOpen) setCustomZoomText(String(percent));
  }, [zoomMenuOpen, percent]);

  const applyCustomZoom = () => {
    const num = Number.parseFloat(customZoomText.replace('%', '').trim());
    if (!Number.isFinite(num)) return;
    onZoomChange(clampZoom(num / 100, ZOOM_MIN, ZOOM_MAX), true);
    setZoomMenuOpen(false);
  };

  // 更多菜单（收纳平移、适应宽度与窄屏面板切换）
  const moreButtonRef = useRef<HTMLButtonElement>(null);
  const [moreOpen, setMoreOpen] = useState(false);

  // 保存状态解析
  const statusInfo = useMemo(() => {
    if (saveStatus.conflict) {
      return { tone: 'conflict' as const, label: '有冲突', title: '存在版本冲突，请使用顶部横幅合并或恢复', clickable: false };
    }
    if (!saveStatus.online) {
      return {
        tone: 'offline' as const,
        label: '离线草稿',
        title: saveStatus.dirty ? '当前离线，修改已暂存到本机浏览器草稿' : '当前离线，已载入本机草稿',
        clickable: false,
      };
    }
    if (saveStatus.error) {
      return { tone: 'error' as const, label: '同步失败', title: `${saveStatus.error}（点击立即重试保存）`, clickable: true };
    }
    if (saveStatus.saving) {
      return { tone: 'saving' as const, label: '保存中…', title: '正在同步当前修改到服务端', clickable: false };
    }
    if (saveStatus.dirty) {
      return { tone: 'dirty' as const, label: '未保存', title: '有尚未同步的更改，点击立即保存（Ctrl+S）', clickable: true };
    }
    return { tone: 'saved' as const, label: '已保存', title: '所有修改已同步保存', clickable: false };
  }, [saveStatus]);

  const isFitWidthActive = zoom !== 'fit' && Math.abs(effectiveZoom - fitWidthValue) < 0.015;
  const inspectorTitle = selectedCount > 0
    ? `${inspectorOpen ? '隐藏' : '显示'}属性面板（当前：对象属性，已选 ${selectedCount} 项）`
    : `${inspectorOpen ? '隐藏' : '显示'}属性面板（当前：页面设置）`;

  return (
    <footer className={styles.footer} aria-label="编辑状态与视图控制">
      {/* 左区：视图区域开关（页面栏 / 原稿对照 / 属性） */}
      <div className={styles.leftGroup} role="group" aria-label="视图区域开关">
        <button
          type="button"
          className={styles.toggleBtn}
          aria-pressed={railOpen}
          title={`${railOpen ? '隐藏' : '显示'}页面栏 (Ctrl+B)`}
          onClick={onToggleRail}
        >
          <EditorIcon name="panelLeft" />
          <span className={styles.toggleLabel}>页面栏</span>
        </button>
        <button
          type="button"
          className={styles.toggleBtn}
          aria-pressed={reference}
          disabled={!hasSourceImage}
          title={hasSourceImage ? `${reference ? '关闭' : '开启'}原稿对照` : '当前页无原稿图片，无法对照'}
          onClick={onToggleReference}
        >
          <EditorIcon name="compareColumns" />
          <span className={styles.toggleLabel}>原稿对照</span>
        </button>
        <button
          type="button"
          className={styles.toggleBtn}
          aria-pressed={inspectorOpen}
          title={inspectorTitle}
          onClick={onToggleInspector}
        >
          <span className={styles.iconWithDot}>
            <EditorIcon name="panelRight" />
            {selectedCount > 0 && <i className={styles.selectionDot} aria-hidden="true" />}
          </span>
          <span className={styles.toggleLabel}>属性</span>
        </button>
      </div>

      {/* 中区：页面导航（支持点击输入跳页 + 悬停缩略图预览） */}
      <nav className={styles.centerGroup} aria-label="页面导航">
        {isMultiPage ? (
          <>
            <button
              type="button"
              className={styles.navArrowBtn}
              disabled={pageIndex === 0}
              aria-label="上一页"
              title="上一页 (PageUp)"
              onClick={() => {
                const previous = pages[pageIndex - 1];
                if (previous) onSelectPage(previous.page_no);
              }}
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
                  onKeyDown={onPageInputKeyDown}
                />
                <span className={styles.pageTotal}>/ {totalPages}</span>
              </label>
            ) : (
              <button
                ref={navIndicatorRef}
                type="button"
                className={styles.pageIndicatorBtn}
                title="点击输入页码跳转；悬停可预览全部页面"
                onClick={() => {
                  clearPreviewTimers();
                  setPreviewOpen(false);
                  setPageDraft(String(pageIndex + 1));
                  setEditingPage(true);
                }}
                onMouseEnter={schedulePreviewOpen}
                onMouseLeave={schedulePreviewClose}
                onFocus={schedulePreviewOpen}
                onBlur={schedulePreviewClose}
              >
                <strong>{pageIndex + 1}</strong>
                <span>/ {totalPages}</span>
              </button>
            )}
            <button
              type="button"
              className={styles.navArrowBtn}
              disabled={pageIndex >= totalPages - 1}
              aria-label="下一页"
              title="下一页 (PageDown)"
              onClick={() => {
                const next = pages[pageIndex + 1];
                if (next) onSelectPage(next.page_no);
              }}
            >
              <EditorIcon name="chevronRight" />
            </button>
          </>
        ) : (
          <span className={styles.singlePagePill} title="当前课件共 1 页">
            1 / 1
          </span>
        )}
      </nav>

      {/* 右区：状态信息 + 缩放 + 更多 + 快捷键 */}
      <div className={styles.rightGroup}>
        {/* 保存状态 / 选中对象数 / 页面尺寸 */}
        <div className={styles.statusStrip}>
          {statusInfo.clickable ? (
            <button
              type="button"
              className={styles.statusChip}
              data-tone={statusInfo.tone}
              title={statusInfo.title}
              onClick={onSaveNow}
            >
              <i className={styles.statusDot} aria-hidden="true" />
              <span>{statusInfo.label}</span>
            </button>
          ) : (
            <span className={styles.statusChip} data-tone={statusInfo.tone} title={statusInfo.title}>
              <i className={styles.statusDot} aria-hidden="true" />
              <span>{statusInfo.label}</span>
            </span>
          )}
          {selectedCount > 0 && (
            <span className={styles.selectionChip} title={`当前选中 ${selectedCount} 个画布对象`}>
              已选 {selectedCount} 项
            </span>
          )}
          {dimensionsText && (
            <span className={styles.dimChip} title={`画布尺寸 ${Math.round(page.width)}×${Math.round(page.height)}`}>
              {dimensionsText}
            </span>
          )}
        </div>

        {/* 缩放控件：− [悬停展开滑杆] 75% ▾ + [适应图标] */}
        <div className={styles.zoomCluster} role="group" aria-label="画布缩放">
          <button
            type="button"
            className={styles.zoomStepBtn}
            aria-label="缩小画布"
            title="缩小画布（Ctrl + 滚轮）"
            disabled={effectiveZoom <= ZOOM_MIN + 0.0001}
            onClick={() => onZoomChange(clampZoom(effectiveZoom - ZOOM_STEP, ZOOM_MIN, ZOOM_MAX), true)}
          >
            −
          </button>
          <div className={styles.sliderReveal}>
            <input
              type="range"
              className={styles.zoomSlider}
              aria-label="自由缩放百分比"
              title="拖动平滑调整缩放比例"
              min={minPercent}
              max={maxPercent}
              step={1}
              value={Math.min(maxPercent, Math.max(minPercent, percent))}
              onChange={event => onZoomChange(clampZoom(Number(event.target.value) / 100, ZOOM_MIN, ZOOM_MAX), false)}
            />
          </div>
          <button
            ref={zoomMenuButtonRef}
            type="button"
            className={styles.zoomPercentBtn}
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
            className={styles.zoomStepBtn}
            aria-label="放大画布"
            title="放大画布（Ctrl + 滚轮）"
            disabled={effectiveZoom >= ZOOM_MAX - 0.0001}
            onClick={() => onZoomChange(clampZoom(effectiveZoom + ZOOM_STEP, ZOOM_MIN, ZOOM_MAX), true)}
          >
            ＋
          </button>
          <button
            type="button"
            className={styles.fitIconBtn}
            aria-label="适应页面"
            aria-pressed={zoom === 'fit'}
            title={`适应页面（约 ${fitPercent}%）`}
            onClick={() => onZoomChange('fit', true)}
          >
            <EditorIcon name="fitScreen" />
          </button>
        </div>

        {/* 平移模式激活时的快捷退出提示徽章 */}
        {panMode && (
          <button
            type="button"
            className={styles.panActiveChip}
            aria-pressed="true"
            title="当前处于平移模式，点击退出恢复选择（平时按住空格即可拖动）"
            onClick={onTogglePanMode}
          >
            <EditorIcon name="hand" />
            <span>平移中</span>
          </button>
        )}

        {/* 更多 & 快捷键 */}
        <div className={styles.utilityGroup}>
          <button
            ref={moreButtonRef}
            type="button"
            className={styles.iconActionBtn}
            aria-label="更多画布选项"
            aria-expanded={moreOpen}
            title="更多选项（平移模式、适应宽度等）"
            onClick={() => setMoreOpen(open => !open)}
          >
            <EditorIcon name="moreHorizontal" />
          </button>
          <button
            ref={helpButtonRef}
            type="button"
            className={styles.iconActionBtn}
            aria-label="编辑快捷键"
            aria-expanded={helpOpen}
            title="编辑快捷键"
            onClick={onToggleHelp}
          >
            <EditorIcon name="help" />
          </button>
        </div>
      </div>

      {/* 缩放预设与自定义输入弹层 */}
      {zoomMenuOpen && (
        <EditorPopover anchor={zoomMenuButtonRef} label="画布缩放菜单" above onClose={() => setZoomMenuOpen(false)}>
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
                placeholder="25-400"
                value={customZoomText}
                onChange={event => setCustomZoomText(event.target.value.replace(/[^\d.]/g, ''))}
              />
              <span>%</span>
              <button type="submit">应用</button>
            </form>
            <div className={styles.menuDivider} />
            <button
              type="button"
              role="menuitemradio"
              aria-checked={zoom === 'fit'}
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
                onZoomChange(clampZoom(fitWidthValue, ZOOM_MIN, ZOOM_MAX), true);
                setZoomMenuOpen(false);
              }}
            >
              <span>适应宽度</span>
              <small>{fitWidthPercent}%</small>
            </button>
            <div className={styles.menuDivider} />
            {ZOOM_PRESETS.map(preset => {
              const presetPct = Math.round(preset * 100);
              const active = zoom !== 'fit' && Math.abs(effectiveZoom - preset) < 0.01;
              return (
                <button
                  key={presetPct}
                  type="button"
                  role="menuitemradio"
                  aria-checked={active}
                  className={styles.menuItem}
                  onClick={() => {
                    onZoomChange(preset, true);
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

      {/* 更多选项弹层 */}
      {moreOpen && (
        <EditorPopover anchor={moreButtonRef} label="更多画布选项" above onClose={() => setMoreOpen(false)}>
          <div className={styles.moreMenu} role="menu">
            <button
              type="button"
              role="menuitemcheckbox"
              aria-checked={panMode}
              className={styles.moreItem}
              onClick={() => {
                onTogglePanMode();
                setMoreOpen(false);
              }}
            >
              <EditorIcon name="hand" />
              <span className={styles.moreItemText}>
                <strong>平移画布模式</strong>
                <small>提示：按住空格或中键可随时拖动</small>
              </span>
              {panMode && <EditorIcon name="check" />}
            </button>
            <button
              type="button"
              role="menuitem"
              className={styles.moreItem}
              onClick={() => {
                onZoomChange(clampZoom(fitWidthValue, ZOOM_MIN, ZOOM_MAX), true);
                setMoreOpen(false);
              }}
            >
              <EditorIcon name="fitWidth" />
              <span className={styles.moreItemText}>
                <strong>适应画布宽度</strong>
                <small>当前约 {fitWidthPercent}%</small>
              </span>
            </button>
            <div className={styles.moreNarrowSection}>
              <div className={styles.menuDivider} />
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={railOpen}
                className={styles.moreItem}
                onClick={() => {
                  onToggleRail();
                  setMoreOpen(false);
                }}
              >
                <EditorIcon name="panelLeft" />
                <span className={styles.moreItemText}><strong>页面栏</strong></span>
                {railOpen && <EditorIcon name="check" />}
              </button>
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={reference}
                disabled={!hasSourceImage}
                className={styles.moreItem}
                onClick={() => {
                  onToggleReference();
                  setMoreOpen(false);
                }}
              >
                <EditorIcon name="compareColumns" />
                <span className={styles.moreItemText}><strong>原稿对照</strong></span>
                {reference && <EditorIcon name="check" />}
              </button>
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={inspectorOpen}
                className={styles.moreItem}
                onClick={() => {
                  onToggleInspector();
                  setMoreOpen(false);
                }}
              >
                <EditorIcon name="panelRight" />
                <span className={styles.moreItemText}><strong>属性面板</strong></span>
                {inspectorOpen && <EditorIcon name="check" />}
              </button>
            </div>
            {dimensionsText && (
              <div className={styles.moreMeta}>
                画布尺寸：{dimensionsText}
              </div>
            )}
          </div>
        </EditorPopover>
      )}

      {/* 快捷键弹层（固定在最右侧 ? 图标上方） */}
      {helpOpen && (
        <EditorPopover anchor={helpButtonRef} label="编辑快捷键" above onClose={onCloseHelp}>
          <ShortcutHelp />
        </EditorPopover>
      )}

      {/* 多页悬停缩略图快跳弹层 */}
      {previewOpen && isMultiPage && previewPos && createPortal(
        <div
          ref={previewPanelRef}
          className={styles.pagePreviewPopover}
          style={{ left: previewPos.left, bottom: previewPos.bottom }}
          role="dialog"
          aria-label="快速跳转页面缩略图"
          onMouseEnter={clearPreviewTimers}
          onMouseLeave={schedulePreviewClose}
        >
          <div className={styles.pagePreviewHeader}>
            <span>快速跳转（共 {totalPages} 页）</span>
            <small>PageUp / PageDown 翻页</small>
          </div>
          <div className={styles.pagePreviewGrid}>
            {pages.map((candidate, index) => {
              const original = sourceFor(candidate);
              const active = candidate.page_no === page.page_no;
              const thumbScale = 104 / Math.max(1, candidate.width);
              return (
                <button
                  key={candidate.page_no}
                  type="button"
                  className={styles.previewCard}
                  aria-current={active ? 'page' : undefined}
                  onClick={() => {
                    onSelectPage(candidate.page_no);
                    setPreviewOpen(false);
                  }}
                >
                  <span
                    className={styles.previewThumb}
                    style={{ aspectRatio: `${candidate.width}/${candidate.height}` }}
                  >
                    {candidate.preparation?.status === 'ready' && (candidate.modified || !original?.image_url) ? (
                      <span className={styles.previewThumbCanvas}>
                        <ScenePageView
                          page={candidate}
                          scale={thumbScale}
                          master={theme ? { theme, index: index + 1, total: totalPages } : undefined}
                        />
                      </span>
                    ) : original?.image_url ? (
                      <img src={original.image_url} alt="" loading="lazy" draggable={false} />
                    ) : null}
                  </span>
                  <span className={styles.previewCardLabel}>
                    <b>{index + 1}</b>
                    <span>{original?.title || `第 ${index + 1} 页`}</span>
                  </span>
                </button>
              );
            })}
          </div>
        </div>,
        window.document.body,
      )}
    </footer>
  );
}
