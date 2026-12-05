import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { getDocument, getMaterialRenders } from '@/api/documents';
import { useScopedQueryKeys } from '@/api/queryKeys';
import { SUBJECT_LABELS } from '@/labs/types';
import { customBlockBadge } from '@/canvas/customBlocks';
import { pageThumbUrl } from '@/components/presentation/pageUrls';
import type { WorkSummary } from '@/api/works';
import { relativeAssetTime, SPACE_KIND_LABEL, spaceItemHref, type SpaceItem } from './spaceItems.ts';
import styles from '../SpacePage.module.css';

type WorkCover = WorkSummary & { subject?: string; preview_url?: string };

const SceneThumbnail = lazy(() => import('@/components/presentation/ThumbnailRail')
  .then(module => ({ default: module.SceneThumbnail })));

async function loadMaterialCover(id: string, signal: AbortSignal) {
  const renders = await getMaterialRenders(id, signal);
  const firstRender = renders.pages.find(page => page.page_no === 1);
  const image = firstRender
    ? pageThumbUrl(`/api/v1/materials/${encodeURIComponent(id)}/${firstRender.image_url}`)
    : undefined;
  // Project and HTML imports can provide a raster background without the editable objects.
  if (image && renders.engine !== 'project_package' && renders.engine !== 'offline_html_import') return { image };
  const document = await getDocument(id, signal);
  const page = document.pages[0];
  return {
    image,
    page,
    master: document.theme ? { theme: document.theme, index: 1, total: document.pages.length } : undefined,
  };
}

export function SpaceCover({ item, eager = false }: { item: SpaceItem; eager?: boolean }): JSX.Element {
  const host = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const materialStatus = item.kind === 'material' ? item.record.status : undefined;
  const keys = useScopedQueryKeys();
  const { data: cover } = useQuery({
    queryKey: [...keys.material(item.id), 'cover', materialStatus],
    queryFn: ({ signal }) => loadMaterialCover(item.id, signal),
    enabled: (eager || visible) && (materialStatus === 'ready' || materialStatus === 'awaiting_confirmation'),
    retry: false,
  });
  useEffect(() => {
    if (!materialStatus || eager || visible || !host.current) return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) setVisible(true);
    }, { rootMargin: '100px' });
    observer.observe(host.current);
    return () => observer.disconnect();
  }, [materialStatus, eager, visible]);

  const work = item.kind === 'work' ? item.record as WorkCover : undefined;
  const scene = cover?.page?.rendered_only && cover.image ? undefined : cover?.page;
  const image = scene ? undefined : cover?.image ?? work?.preview_url;
  const imageKey = `${image ?? ''}:${materialStatus ?? ''}`;
  const [failedImage, setFailedImage] = useState<string>();
  const hasImage = Boolean(image && imageKey !== failedImage);
  const status = item.kind === 'material' && (item.record.status === 'processing' ? '转换中'
    : item.record.status === 'failed' ? '转换失败' : null);
  const initial = <span className={styles.coverInitial} aria-hidden="true">{Array.from(item.title)[0]}</span>;
  return <div ref={host} className={styles.cardCover} data-kind={item.kind} data-subject={work?.subject}>
    {hasImage && <img key={imageKey} src={image} alt="" loading={eager ? 'eager' : 'lazy'} decoding="async" onError={() => setFailedImage(imageKey)}/>}
    {scene ? (
      <Suspense fallback={initial}>
        <div className={styles.coverScene} aria-hidden="true" ref={node => node?.setAttribute('inert', '')}
          style={{ aspectRatio: scene.width / scene.height }}>
          <SceneThumbnail page={scene} master={cover?.master}/>
        </div>
      </Suspense>
    ) : !hasImage && item.kind !== 'block' && initial}
    {item.kind === 'block' && <div className={styles.blockCoverDetail}>
      <span className={styles.blockGlyph} aria-hidden="true"><i/><i/><i/></span>
      <strong>{item.record.kind === 'aiRule' ? 'AI 规则积木' : `${item.record.sub.nodes.filter((n) => n.type !== 'portIn' && n.type !== 'portOut').length} 个对象`}</strong>
      <span>{customBlockBadge(item.record)}</span>
    </div>}
    <span className={styles.coverKind}>{SPACE_KIND_LABEL[item.kind]}</span>
    {status && <span className={styles.coverStatus} data-failed={item.kind === 'material' && item.record.status === 'failed'}>{status}</span>}
  </div>;
}

function itemMetadata(item: SpaceItem, now: number): string {
  const time = relativeAssetTime(item.time, now);
  if (item.kind === 'material') return [`${item.record.page_count} 页`, time].filter(Boolean).join(' · ');
  if (item.kind === 'block') return time ? `创建于 ${time}` : '';
  const work = item.record as WorkCover;
  const subject = work.subject && (SUBJECT_LABELS[work.subject as keyof typeof SUBJECT_LABELS] ?? work.subject);
  return [subject || `${work.node_count} 个积木`, time].filter(Boolean).join(' · ');
}

export function SpaceCard({ item, now, onDelete }: {
  item: SpaceItem; now: number; onDelete: (item: SpaceItem) => void;
}): JSX.Element {
  const more = useRef<HTMLDetailsElement>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (more.current && !more.current.contains(event.target as Node)) more.current.open = false;
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !more.current?.open) return;
      more.current.open = false;
      more.current.querySelector('summary')?.focus();
      event.preventDefault();
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);

  const label = SPACE_KIND_LABEL[item.kind];
  const action = item.kind === 'material' ? '打开课件' : item.kind === 'work' ? '在画布中打开' : '在画布中使用';
  return <article className={styles.card} data-menu-open={open || undefined}>
    <Link className={styles.cardLink} to={spaceItemHref(item)} aria-label={`${action}：${item.title}`}>
      <SpaceCover item={item}/>
      <div className={styles.cardBody}>
        <h3>{item.title}</h3>
        <p>{itemMetadata(item, now)}</p>
      </div>
    </Link>
    <details ref={more} className={styles.cardMenu} onToggle={event => setOpen(event.currentTarget.open)}>
      <summary aria-label={`${item.title}的更多操作`}>⋯</summary>
      <div className={styles.menuActions}>
        <Link to={spaceItemHref(item)} onClick={() => { if (more.current) more.current.open = false; }}>{action}</Link>
        <button type="button" className={styles.removeItem} onClick={() => {
          if (more.current) {
            more.current.open = false;
            more.current.querySelector('summary')?.focus();
          }
          onDelete(item);
        }}>删除{label}</button>
      </div>
    </details>
  </article>;
}
