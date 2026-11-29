/**
 * WorkshopPage.tsx —— 定象坊(/workshop):纯粹的个人创作工坊
 *
 * § 01 创作门面与万物积木台，§ 02 我的作品，§ 03 从一件标本开始。
 * 旧标本筛选链接继续重定向到广场标本柜。
 */
import { useCallback, useEffect } from 'react';
import { Link, Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { MainSiteNav } from '@/components/home/MainSiteNav';
import { prefetchRouteWhenIdle, routePrefetchHandlers } from '@/components/navigation/routePrefetch';
import { WorkshopIntroBanner } from '@/components/intros/WorkshopIntroBanner';
import { worksApi } from '@/api/works';
import { useAccountScope } from '@/state/accountSession';
import { useScopedQueryKeys } from '@/api/queryKeys';
import { readSpacePreferences, subjectLabelToCategory } from '@/state/spacePreferences';
import {
  ALL_ITEMS, STARTER_SPECIMENS, CatalogCard, isValidTemplateCategory,
} from './workshop/specimenCatalog';
import specimenStyles from './workshop/SpecimenCatalog.module.css';
import styles from './WorkshopPage.module.css';

// 标本柜类型与组件的兼容再导出,防止外部引用断裂。
export { CatalogCard, TopicCatalog, type CatalogItem, type WorkshopTopic } from './workshop/specimenCatalog';
export { CALCULUS_TOPICS, LAB408_TOPICS } from './workshop/specimenCatalog';

function CanvasGlyph(): JSX.Element {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false">
      <rect x="3.2" y="4" width="17.6" height="16" rx="3" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <circle cx="8.2" cy="9.2" r="1.7" fill="currentColor" />
      <circle cx="16" cy="15" r="1.7" fill="currentColor" />
      <path d="M8.2 9.2 16 15M8.6 15h4.2" fill="none" stroke="currentColor" strokeWidth="1.1" strokeDasharray="2 2.2" />
    </svg>
  );
}

function SkeletonRows(): JSX.Element {
  return (
    <div aria-hidden="true">
      <div className={styles.skeletonGrid}>
        {Array.from({ length: 3 }, (_, i) => <span key={i} className={styles.skeletonRow} />)}
      </div>
      <span className="visually-hidden" role="status">载入中…</span>
    </div>
  );
}

export function WorkshopPage(): JSX.Element {
  const navigate = useNavigate();
  const scope = useAccountScope();
  const preferredSubjectLabel = readSpacePreferences(scope).defaultSubject;
  const preferredCategory = subjectLabelToCategory(preferredSubjectLabel);
  const preferredPlazaHref = `/plaza?tab=specimens&subject=${preferredCategory}`;
  const [searchParams] = useSearchParams();
  const keys = useScopedQueryKeys();
  const queryClient = useQueryClient();
  const worksQuery = useQuery({ queryKey: keys.works(), queryFn: worksApi.list, refetchOnMount: 'always' });
  const works = worksQuery.data?.works ?? null;
  const loadError = worksQuery.isError ? '作品列表加载失败,请重试。' : '';
  useEffect(() => prefetchRouteWhenIdle('canvas'), []);

  const openWork = useCallback((wid: string) => {
    navigate(`/canvas?work=${encodeURIComponent(wid)}`, { state: { from: '/workshop', fromLabel: '← 定象坊', restoreScroll: true } });
  }, [navigate]);

  const blank = useCallback(() => {
    navigate('/canvas', { state: { blank: true, from: '/workshop', fromLabel: '← 定象坊', restoreScroll: true } });
  }, [navigate]);

  const openBlockCreator = useCallback(() => {
    navigate('/canvas', {
      state: { blank: true, openBlockCreator: true, from: '/workshop', fromLabel: '← 定象坊', restoreScroll: true },
    });
  }, [navigate]);

  const openTemplate = useCallback((key: string) => {
    navigate(`/canvas?template=${encodeURIComponent(key)}`, { state: { from: '/workshop', fromLabel: '← 定象坊', restoreScroll: true } });
  }, [navigate]);

  const remove = useCallback(async (wid: string) => {
    if (!window.confirm('删除这个作品?已发布的分享链接会一并失效。')) return;
    try {
      await worksApi.remove(wid);
      type WorksResponse = Awaited<ReturnType<typeof worksApi.list>>;
      queryClient.setQueryData<WorksResponse>(keys.works(), (data) =>
        data ? { ...data, works: data.works.filter((x) => x.work_id !== wid) } : data);
    } catch {
      window.alert('删除失败。');
    }
  }, [keys, queryClient]);

  /* ---------- 旧链接平滑重定向:标本柜相关参数统一迁往广场 ---------- */
  const legacySubject = searchParams.get('subject');
  const legacyTopic = searchParams.get('topic');
  const legacyQuery = searchParams.get('q');
  if (legacySubject !== null || legacyTopic !== null || legacyQuery !== null) {
    const next = new URLSearchParams({ tab: 'specimens' });
    if (isValidTemplateCategory(legacySubject)) next.set('subject', legacySubject);
    if (legacyTopic) next.set('topic', legacyTopic);
    if (legacyQuery) next.set('q', legacyQuery);
    return <Navigate to={`/plaza?${next}`} replace />;
  }

  return <>
    <MainSiteNav current="canvas" />
    <div className={`${styles.catalogPage} studio-scope atelier-paper`}>

      <main className={styles.main}>
        <section className={styles.heroSection} aria-label="定象坊开篇与万物积木台">
          <header className={styles.pageHead}>
            <div className={styles.headCopy}>
              <div className={styles.headBadge}>
                <span className={styles.secNo}>§ 01</span> DINGXIANG ATELIER · 定象坊
              </div>
              <h1 className={styles.title}>
                以积木为语，<br /><span className={styles.titleHighlight}>定万物之象。</span>
              </h1>
              <p className={styles.lead}>
                不止于数学、物理与算法——你可以拼装内置真内核<strong>积木</strong>，也可以用一句话自造任意领域的交互积木。连上线，规律就活起来；嵌进通文册，知识就成了可触摸的实验。
              </p>
              <div className={styles.headActions}>
                <button type="button" className={styles.blankButton} {...routePrefetchHandlers('/canvas')} onClick={blank}>＋ 新建空白画布</button>
                <Link to={preferredPlazaHref} className={styles.secondaryButton}>逛广场标本柜（{preferredSubjectLabel}） →</Link>
              </div>
              <div className={styles.headMetrics}>
                <div className={styles.headMetric}>
                  <strong>{ALL_ITEMS.length}</strong>
                  <span>内置真内核标本</span>
                </div>
                <div className={styles.headMetric}>
                  <strong>6 + ∞</strong>
                  <span>内置领域与自由自造</span>
                </div>
                <div className={styles.headMetric}>
                  <strong>{works === null ? '—' : works.length}</strong>
                  <span>我的已存作品</span>
                </div>
                <div className={styles.headMetric}>
                  <strong>零安装</strong>
                  <span>浏览器实时运行</span>
                </div>
              </div>
            </div>

            <WorkshopIntroBanner />
          </header>

          <section className={styles.blocksStage} aria-labelledby="workshop-blocks">
            <div className={styles.blocksStageHead}>
              <span>BLOCKS · 万物积木台</span>
              <h2 id="workshop-blocks">选现成，或自造万物</h2>
              <p>内置六大真内核领域，亦可自由定义任意规则</p>
            </div>
            <div className={styles.blocksGrid}>
              {([
                ['calculus', 'ƒ', '函数积木', '高等数学'],
                ['linalg', '⊞', '矩阵积木', '线性代数'],
                ['mechanics', '→', '物理场积木', '大学物理'],
                ['lab408', '⌗', '算法积木', '408 专题'],
                ['deep', '∇', '网络积木', '深度学习'],
                ['business', '▥', '决策积木', '办公数据'],
              ] as const).map(([subject, glyph, label, detail]) => (
                <Link
                  key={subject}
                  to={`/plaza?tab=specimens&subject=${subject}`}
                  data-preferred={subject === preferredCategory || undefined}
                >
                  <span aria-hidden="true">{glyph}</span>
                  <div className={styles.blockText}>
                    <strong>{label}</strong>
                    <small>{detail}{subject === preferredCategory ? ' · 优先' : ''}</small>
                  </div>
                </Link>
              ))}
            </div>
            <button type="button" className={styles.forgeCard} {...routePrefetchHandlers('/canvas')} onClick={openBlockCreator}>
              <span className={styles.forgeLabel}>CUSTOM BLOCK · 自由造物</span>
              <strong>＋ 创建你的积木</strong>
              <span>化学、生物、金融、电路……用一句话定义万物之象</span>
              <span className={styles.forgeAction}>立即进入画布铸造 →</span>
            </button>
          </section>
        </section>

        <section className={styles.section} aria-labelledby="workshop-mine">
          <div className={styles.sectionHead}>
            <div>
              <p className={styles.sectionEyebrow}><span className={styles.secNo}>§ 02</span> MY WORKS / 个人沉淀</p>
              <h2 id="workshop-mine" className={styles.sectionTitle}>我的作品</h2>
            </div>
            <span className={styles.countPill}>{works === null ? '载入中' : `${works.length} 件`}</span>
          </div>
          {loadError ? <p className={styles.loadError} role="status">{loadError} <button type="button" onClick={() => void worksQuery.refetch()}>重试</button></p> : null}
          {works === null && !loadError ? <SkeletonRows /> : null}
          {works && works.length === 0 ? (
            <div className={styles.empty}>
              <span className={styles.emptyIcon} aria-hidden="true"><CanvasGlyph /></span>
              <p className={styles.emptyTitle}>画布还空着</p>
              <p className={styles.emptyLead}>从一张空白画布开始，或去广场标本柜挑一件现成的仪器改造。</p>
              <div className={styles.emptyActions}>
                <button type="button" className={styles.blankButton} onClick={blank}>＋ 新建空白画布</button>
                <Link to={preferredPlazaHref} className={styles.secondaryButton}>去广场挑一件标本 →</Link>
              </div>
            </div>
          ) : null}
          {works && works.length > 0 ? (
            <ul className={styles.workList}>
              {works.map((w) => (
                <li key={w.work_id} className={styles.workCard}>
                  <button type="button" className={styles.workMain} onClick={() => openWork(w.work_id)}>
                    <span className={styles.workGlyph} aria-hidden="true"><CanvasGlyph /></span>
                    <span className={styles.workBody}>
                      <b>{w.title || '未命名作品'}</b>
                      <span className={styles.workMeta}>
                        {w.node_count} 个对象 · v{w.revision}
                        {w.forked_from_share ? ' · 改造自画廊' : ''}
                      </span>
                    </span>
                    <span className={styles.workArrow} aria-hidden="true">→</span>
                  </button>
                  <button
                    type="button"
                    className={styles.workDel}
                    aria-label={`删除 ${w.title || '未命名作品'}`}
                    onClick={() => void remove(w.work_id)}
                  >
                    删除
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
        </section>

        <section className={styles.section} aria-labelledby="workshop-starters">
          <div className={styles.sectionHead}>
            <div>
              <p className={styles.sectionEyebrow}><span className={styles.secNo}>§ 03</span> STARTERS / 精选快速起步</p>
              <h2 id="workshop-starters" className={styles.sectionTitle}>从一件标本开始</h2>
            </div>
            <Link to="/plaza?tab=specimens" className={styles.starterMore}>浏览全部 {ALL_ITEMS.length} 个标本 →</Link>
          </div>
          <div className={specimenStyles.tplGrid} data-starter>
            {STARTER_SPECIMENS.map((item) => <CatalogCard key={item.key} item={item} disabled={false}
              creating={false} actionLabel="打开实验 →" onCreate={() => openTemplate(item.key)} />)}
          </div>
        </section>
      </main>
    </div>
  </>;
}

export default WorkshopPage;
