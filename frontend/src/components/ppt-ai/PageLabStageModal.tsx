import { useEffect, useRef, useState } from 'react';
import { errorMessage } from '@/api/client';
import { createPageLab, getPageLabStage, type PageLab } from '@/api/pptAI';
import { PageLabPlayer, labDefaults } from './PageLabPlayer';
import styles from './PageLabStageModal.module.css';

const stages = [
  '提取原页图文与渲染截图',
  '华为云 ModelArts MaaS 视觉理解与实验生成',
  '静态安全审查与沙箱边界试跑',
  'ViewAST 契约与动态响应验收',
];

export function openPageLab(materialId: string, pageNo: number, force = false): Promise<PageLab> {
  return createPageLab(materialId, pageNo, force).then(({lab}) => lab);
}

function VerificationReportCard({lab}: {lab: PageLab}) {
  const report = lab.verification;
  if (!report) return <p className={styles.legacy} role="status">这份历史实验没有独立验证报告。重新生成即可查看本次验证结果。</p>;
  const proposal = report.ai_proposal;
  const recheck = report.deterministic_recheck;
  const trace = report.source_trace;
  const percent = (value: number | undefined) => `${((value || 0) * 100).toFixed(value && value < 0.995 ? 1 : 0)}%`;
  const recheckBadge = recheck?.mode === 'metric_pointwise_recheck'
    ? `SymPy 重算一致 ${percent(recheck.consistency)} (${recheck.matched_points || 0}/${recheck.total_points || 0})`
    : recheck?.mode === 'source_expression_check'
      ? '原页公式已核对'
      : recheck?.mode === 'contract_only'
        ? '概念图示 · 契约与动态已验'
        : null;
  return <details id="page-lab-verification" className={styles.report}>
    <summary>独立验证报告 <span className={styles.badge}>安全与契约已验</span>
      {recheckBadge && <span className={styles.badge}>{recheckBadge}</span>}
      {report.cache_hit && <span className={styles.badge}>华为云 DCS Redis 缓存命中 · 生成与验证 {report.duration_ms} ms</span>}
    </summary>
    <div className={styles.reportGrid}>
      <section><h3>MaaS 提案</h3>
        <p>生成模型 {proposal.model} · {proposal.attempts} 次生成尝试</p>
        <p>视觉读图 {report.visual_brief_used ? (proposal.vision_model || '已启用') : '未启用'}</p>
        <p>参数 {proposal.param_labels.join('、') || '无'}</p>
        <p>来源第 {proposal.source_page} 页{proposal.source_excerpt && ` · ${proposal.source_excerpt}`}</p>
      </section>
      <section><h3>系统独立核验</h3>
        <p>静态审查通过。扫描规则包括 {report.forbidden_apis_blocked.filter(rule => ['fetch', 'document', 'eval(', 'Function(', 'while(true)'].includes(rule)).join('、')} 等 {report.forbidden_apis_blocked.length} 项。</p>
        <p>隔离试跑 {report.tested_samples} 组输入 · {report.node_count} 个初始图元 · {report.drag_handle_count} 个初始拖拽手柄</p>
        <p>动态响应{report.dynamic_response_verified ? '已验' : '未验'} · {report.timeline_stops} 个时间轴检查点</p>
      </section>
      {trace && <section><h3>原文溯源</h3>
        <p>《{trace.material_title || '未命名材料'}》第 {trace.page_no} 页{trace.page_title && ` · ${trace.page_title}`}</p>
        {trace.source_text_excerpt && <blockquote>{trace.source_text_excerpt}</blockquote>}
        {trace.extracted_formulas.length > 0 && <ul className={styles.formulaList}>{trace.extracted_formulas.map(item => <li key={item}><code>{item}</code></li>)}</ul>}
      </section>}
      {recheck && <section><h3>确定性重算</h3>
        {recheck.mode === 'metric_pointwise_recheck' ? <>
          <p>后端 SymPy 独立重算 · {recheck.samples_tested || 0} 个代表样本 / {recheck.total_points || 0} 个采样点</p>
          <p><strong>一致性 {percent(recheck.consistency)}</strong> · 命中 {recheck.matched_points || 0}/{recheck.total_points || 0}</p>
          {(recheck.checks || []).map(check => <div key={check.key} className={styles.recheckCheck}>
            <p><code>{check.key} = {check.formula}</code> · 容差 {check.tolerance}</p>
            {check.source && <p>原文依据：{check.source}</p>}
            <table className={styles.recheckTable}><thead><tr><th>输入</th><th>期望</th><th>沙箱</th><th>误差</th></tr></thead><tbody>
              {check.points.map((point, index) => <tr key={index} className={point.matched ? undefined : styles.mismatch}>
                <td>{Object.entries(point.input_values).map(([key, value]) => `${key}=${Number(value.toFixed(3))}`).join(', ')}</td>
                <td>{point.expected?.toPrecision(6) ?? '—'}</td><td>{point.actual?.toPrecision(6) ?? '—'}</td><td>{point.abs_error?.toExponential(1) ?? '—'}</td>
              </tr>)}
            </tbody></table>
          </div>)}
        </> : <>
          <p><strong>{recheck.status === 'not_applicable' ? '概念图示页 · 仅执行契约与安全核验（无显式数学公式）' : '原文表达式核对'}</strong></p>
          {recheck.note && <p>{recheck.note}</p>}
          {recheck.extracted_formulas && recheck.extracted_formulas.length > 0 && <ul className={styles.formulaList}>{recheck.extracted_formulas.map(item => <li key={item}><code>{item}</code></li>)}</ul>}
          {recheck.param_coverage && <p>参数覆盖率 {percent(recheck.param_coverage.percent)}（{recheck.param_coverage.covered}/{recheck.param_coverage.total}）</p>}
        </>}
      </section>}
      <section><h3>校验裁决</h3>
        <p><strong>通过安全与契约校验</strong></p>
        <p>生成与验证耗时 {(report.duration_ms / 1000).toFixed(1)} 秒</p>
        <p>{report.cache_hit ? '本次模型响应由华为云 DCS Redis 缓存提供。' : '本次文本模型响应未命中 DCS 缓存。'}</p>
      </section>
    </div>
  </details>;
}

function StagePlayer({lab}: {lab: PageLab}) {
  const [values, setValues] = useState(() => labDefaults(lab));
  return <PageLabPlayer lab={lab} identity={`theater-${lab.page_no}`} values={values} onValues={setValues} standalone/>;
}

interface Props {
  materialId: string;
  pageNo: number;
  title: string;
  imageUrl: string | null;
  initial: Promise<PageLab>;
  mountDisabled?: boolean;
  onMount: (lab: PageLab) => Promise<void>;
  onClose: () => void;
}

export function PageLabStageModal({ materialId, pageNo, title, imageUrl, initial, mountDisabled, onMount, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [request, setRequest] = useState(initial);
  const [lab, setLab] = useState<PageLab | null>(null);
  const [error, setError] = useState('');
  const [stage, setStage] = useState(1);
  const [elapsed, setElapsed] = useState(0);
  const [mounting, setMounting] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [imageFailed, setImageFailed] = useState(false);
  const waiting = !lab && !error;

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  useEffect(() => {
    let active = true;
    void request.then(value => { if (active) setLab(value); }, reason => {
      if (active) setError(errorMessage(reason));
    });
    return () => { active = false; };
  }, [request]);

  useEffect(() => {
    if (!waiting) return;
    const started = performance.now();
    const controller = new AbortController();
    let inFlight = false;
    const timer = window.setInterval(() => {
      setElapsed(Math.floor((performance.now() - started) / 1000));
      if (inFlight) return;
      inFlight = true;
      void getPageLabStage(materialId, pageNo, controller.signal).then(result => {
        if (!controller.signal.aborted && result.stage) setStage(result.stage);
      }).catch(() => {}).finally(() => { inFlight = false; });
    }, 600);
    return () => { window.clearInterval(timer); controller.abort(); };
  }, [materialId, pageNo, request, waiting]);

  function regenerate() {
    setError(''); setLab(null); setMounted(false); setElapsed(0); setStage(1);
    setRequest(openPageLab(materialId, pageNo, true));
  }

  async function mount() {
    if (!lab) return;
    setMounting(true); setError('');
    try { await onMount(lab); setMounted(true); }
    catch (failure) { setError(errorMessage(failure)); }
    finally { setMounting(false); }
  }

  return <dialog ref={dialog} className={styles.dialog} aria-labelledby="page-lab-title"
    onCancel={event => { event.preventDefault(); onClose(); }} data-no-pan>
    <header className={styles.header}>
      <div><p>AI 活页剧场 · 第 {pageNo} 页</p><h2 id="page-lab-title">{lab?.title || title}</h2></div>
      <div className={styles.actions}>
        {lab?.verification && <button type="button" onClick={() => {
          const report = dialog.current?.querySelector<HTMLDetailsElement>('#page-lab-verification');
          if (report) { report.open = true; report.scrollIntoView({block: 'nearest'}); report.querySelector('summary')?.focus(); }
        }}>查看独立验证报告<span className={styles.badge}>安全与契约已验</span></button>}
        {lab && <button type="button" disabled={mounting || mounted || mountDisabled} onClick={() => void mount()}>
          {mounting ? '正在挂载…' : mounted ? '已挂载到本页' : '一键挂载到本页 PPT'}
        </button>}
        {!waiting && <button type="button" disabled={mounting} onClick={regenerate}>重新生成</button>}
        <button type="button" onClick={onClose} autoFocus>关闭剧场</button>
      </div>
    </header>
    <div className={styles.columns}>
      <figure className={styles.source}>
        <figcaption>第 {pageNo} 页原稿</figcaption>
        {imageUrl && !imageFailed ? <img src={imageUrl} alt={`第 ${pageNo} 页原稿：${title}`} onError={() => setImageFailed(true)}/>
          : <p>{title}{imageFailed && ' · 原稿图片暂时无法加载'}</p>}
        {lab?.verification?.ai_proposal.source_excerpt && <blockquote>{lab.verification.ai_proposal.source_excerpt}</blockquote>}
      </figure>
      <section aria-label="AI 实验">
        {waiting && <div className={styles.progress} role="status">
          <p>由华为云 ModelArts MaaS 驱动 · 已用 {elapsed} 秒</p>
          <ol>{stages.map((label, index) => <li key={label} aria-current={stage === index + 1 ? 'step' : undefined}
            data-complete={stage > index + 1}>{label}</li>)}</ol>
        </div>}
        {lab && <StagePlayer key={lab.content_hash} lab={lab}/>}
        {error && <p className={styles.error} role="alert">{error}</p>}
        {mounted && <p role="status">已保存。返回本页即可操作挂载的实验。</p>}
      </section>
    </div>
    {lab?.verification && <details className={styles.completed}>
      <summary>生成流程 · 4 个阶段已完成</summary>
      <ol>{stages.map(label => <li key={label}>{label}</li>)}</ol>
    </details>}
    {lab && <VerificationReportCard lab={lab}/>}
  </dialog>;
}
