import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getAiRecommendations, type PageLab } from '@/api/pptAI';
import type { DeckPage } from '@/components/presentation/DeckPlayer';
import { pageDisplayUrl } from '@/components/presentation/pageUrls';
import { useAccountScope } from '@/state/accountSession';
import { openPageLab, PageLabStageModal } from './PageLabStageModal';
import styles from './PageLabStageModal.module.css';

interface Props {
  materialId: string;
  pages: DeckPage[];
  pageNo: number;
  onSelect: (pageNo: number) => void;
  mountDisabled?: boolean;
  onMount: (pageNo: number, lab: PageLab) => Promise<void>;
}

export function PageLabDiscovery({ materialId, pages, pageNo, onSelect, mountDisabled, onMount }: Props) {
  const scope = useAccountScope();
  const queryClient = useQueryClient();
  const [dismissed, setDismissed] = useState(false);
  const [target, setTarget] = useState<{page: DeckPage; initial: Promise<PageLab>}>();
  const queryKey = [scope, 'page-lab-recommendations', materialId];
  const {data} = useQuery({queryKey, queryFn: () => getAiRecommendations(materialId), staleTime: 30_000});
  const current = pages.find(page => page.page_no === pageNo);
  const recommendations = data?.recommended_pages.filter(item => pages.some(page => page.page_no === item.page_no)) ?? [];
  const recommended = recommendations.find(item => item.page_no === pageNo && item.has_cached_lab) ?? recommendations[0];
  const proposedPage = pages.find(page => page.page_no === recommended?.page_no) ?? current;

  function open(page: DeckPage) {
    if (page.page_no !== pageNo) onSelect(page.page_no);
    setTarget({page, initial: openPageLab(materialId, page.page_no)});
  }

  const action = recommended?.has_cached_lab
    ? proposedPage?.page_no === pageNo ? '查看本页 AI 实验与验证报告' : `跳至第 ${proposedPage?.page_no} 页查看实验`
    : proposedPage?.page_no === pageNo ? '一键生成本页 AI 实验' : `跳至第 ${proposedPage?.page_no} 页并生成实验`;
  return <>
    {!dismissed && proposedPage && <aside className={styles.discovery} aria-label="华为云 MaaS 智能发现">
      <div><strong>华为云 MaaS 智能发现</strong>
        {recommended && data && <span title={recommended.reason}>已扫描全册 {data.total_pages} 页 · 推荐第 {recommended.page_no} 页《{recommended.title}》</span>}
      </div>
      <button type="button" onClick={() => open(proposedPage)}>{action} ✦</button>
      {current && proposedPage.page_no !== current.page_no &&
        <button type="button" onClick={() => open(current)}>本页 AI 实验</button>}
      <button type="button" onClick={() => setDismissed(true)} aria-label="收起智能发现">×</button>
    </aside>}
    {dismissed && current && <div className={styles.collapsedDiscovery}>
      <button type="button" onClick={() => setDismissed(false)}>展开智能发现</button>
    </div>}
    {target && <PageLabStageModal materialId={materialId} pageNo={target.page.page_no}
      title={target.page.title || `第 ${target.page.page_no} 页`}
      imageUrl={pageDisplayUrl(target.page.image_url, target.page.render_bytes) ?? null}
      initial={target.initial} mountDisabled={mountDisabled}
      onMount={lab => onMount(target.page.page_no, lab)} onClose={() => {
        setTarget(undefined);
        void queryClient.invalidateQueries({queryKey});
      }}/>}
  </>;
}
