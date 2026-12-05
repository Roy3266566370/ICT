import { useEffect, useRef, useState } from 'react';
import { errorMessage } from '@/api/client';
import { createPageLabStream, getPageLabStage, type PageLab } from '@/api/pptAI';
import { PageLabPlayer, labDefaults, usePageLabExperimentBridge } from './PageLabPlayer';
import styles from './PageLabStageModal.module.css';

const stages = [
  '提取原页图文与渲染截图',
  '华为云 ModelArts MaaS 视觉理解与实验生成',
  '静态安全审查与沙箱边界试跑',
  'ViewAST 契约与动态响应验收',
];

export function openPageLab(materialId: string, pageNo: number, force = false): Promise<PageLab> {
  return createPageLabStream(materialId, pageNo, force).then(({ lab }) => lab);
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
        </>}
        {recheck.param_coverage && <p>参数覆盖率 {percent(recheck.param_coverage.percent)}（{recheck.param_coverage.covered}/{recheck.param_coverage.total}）</p>}
      </section>}
      <section><h3>校验裁决</h3>
        <p><strong>通过安全与契约校验</strong></p>
        <p>生成与验证耗时 {(report.duration_ms / 1000).toFixed(1)} 秒</p>
        <p>{report.cache_hit ? '本次模型响应由华为云 DCS Redis 缓存提供。' : '本次文本模型响应未命中 DCS 缓存。'}</p>
      </section>
    </div>
  </details>;
}

function StagePlayer({ lab }: { lab: PageLab }) {
  const [values, setValues] = useState(() => labDefaults(lab));
  const nodeId = `theater-${lab.page_no}`;
  const {
    externalCommand,
    aiPulse,
    focusTarget,
    handleTimeChange,
    handlePlayingChange,
    handleUserValues,
  } = usePageLabExperimentBridge({
    lab,
    nodeId,
    editable: true,
    values,
    setValues,
  });

  return (
    <PageLabPlayer
      lab={lab}
      identity={nodeId}
      values={values}
      onValues={handleUserValues}
      standalone
      externalCommand={externalCommand}
      onTimeChange={handleTimeChange}
      onPlayingChange={handlePlayingChange}
      aiPulse={aiPulse}
      focusTarget={focusTarget}
    />
  );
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
  const [stageMessage, setStageMessage] = useState('');
  const [elapsed, setElapsed] = useState(0);
  const [mounting, setMounting] = useState(false);
  const [mountedLab, setMountedLab] = useState<PageLab | null>(null);
  const [settled, setSettled] = useState(false);
  const [revisionOpen, setRevisionOpen] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [previousLab, setPreviousLab] = useState<PageLab | null>(null);
  const revisionRequest = useRef<AbortController | null>(null);
  const [revising, setRevising] = useState(false);
  const [revisionStatus, setRevisionStatus] = useState('');
  const feedbackInput = useRef<HTMLTextAreaElement>(null);
  const mounted = lab !== null && lab === mountedLab;
  const [imageFailed, setImageFailed] = useState(false);
  const waiting = !lab && !error;

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => {
      revisionRequest.current?.abort();
      element?.close();
    };
  }, []);

  useEffect(() => {
    let active = true;
    void request.then(value => {
      if (!active) return;
      setLab(value);
      setSettled(true);
    }, reason => {
      if (!active) return;
      setError(errorMessage(reason));
      setSettled(true);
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
        if (!controller.signal.aborted) {
          if (result.stage) setStage(result.stage);
          if (result.message) setStageMessage(result.message);
        }
      }).catch(() => {}).finally(() => { inFlight = false; });
    }, 600);
    return () => { window.clearInterval(timer); controller.abort(); };
  }, [materialId, pageNo, request, waiting]);

  function regenerate() {
    setError(''); setLab(null); setElapsed(0); setStage(1); setStageMessage('');
    setSettled(false); setPreviousLab(null); setRevisionOpen(false); setFeedback('');
    const controller = new AbortController();
    setRequest(
      createPageLabStream(
        materialId,
        pageNo,
        true,
        {
          onProgress: (info) => {
            if (info.stage) setStage(info.stage);
            if (info.message) setStageMessage(info.message);
          },
          onSkeleton: (skeletonLab) => {
            setLab(skeletonLab);
          },
        },
        controller.signal,
      ).then(({ lab: finalLab }) => finalLab),
    );
  }

  useEffect(() => {
    if (revisionOpen) feedbackInput.current?.focus();
  }, [revisionOpen]);

  async function revise() {
    const change = feedback.trim();
    if (!lab || !settled || !change || revisionRequest.current || mounting) return;
    const controller = new AbortController();
    revisionRequest.current = controller;
    setRevising(true);
    setError('');
    setRevisionStatus('AI 正在修改当前实验…');
    try {
      const result = await createPageLabStream(materialId, pageNo, true, {
        onProgress: ({ message }) => {
          if (!controller.signal.aborted && message) setRevisionStatus(message);
        },
      }, controller.signal, {
        feedback: change,
        previous: { title: lab.title, summary: lab.summary, program: lab.program, params: lab.params, timeline: lab.timeline },
      });
      if (controller.signal.aborted) return;
      setPreviousLab(lab);
      setLab(result.lab);
      setFeedback('');
      setRevisionOpen(false);
    } catch (failure) {
      if (!controller.signal.aborted) setError(errorMessage(failure));
    } finally {
      if (revisionRequest.current === controller) revisionRequest.current = null;
      if (!controller.signal.aborted) setRevising(false);
    }
  }

  function restorePrevious() {
    if (!previousLab) return;
    setLab(previousLab);
    setPreviousLab(null);
    setError('');
  }

  async function mount() {
    if (!lab || revisionRequest.current) return;
    setMounting(true); setError('');
    try { await onMount(lab); setMountedLab(lab); }
    catch (failure) { setError(errorMessage(failure)); }
    finally { setMounting(false); }
  }

  return <dialog ref={dialog} className={styles.dialog} aria-labelledby="page-lab-title"
    onCancel={event => { event.preventDefault(); onClose(); }} data-no-pan>
    <header className={styles.header}>
      <div className={styles.titleBlock}>
        <div className={styles.eyebrowRow}>
          <p>生成实验 · 第 {pageNo} 页</p>
          {lab?.verification && (
            <button
              type="button"
              className={styles.verifyBadgeBtn}
              title="点击查看独立安全与数学验证报告"
              onClick={() => {
                const report = dialog.current?.querySelector<HTMLDetailsElement>('#page-lab-verification');
                if (report) {
                  report.open = true;
                  report.scrollIntoView({ block: 'nearest' });
                  report.querySelector('summary')?.focus();
                }
              }}
            >
              ✓ 安全与契约已验
            </button>
          )}
        </div>
        <h2 id="page-lab-title">{lab?.title || title}</h2>
      </div>
      <div className={styles.actions}>
        {lab && (
          <button
            type="button"
            className={styles.primaryActionBtn}
            disabled={mounting || revising || mounted || mountDisabled}
            onClick={() => void mount()}
          >
            {mounting ? '正在挂载…' : mounted ? '✓ 已挂载到本页' : '挂载到本页'}
          </button>
        )}
        {lab && (
          <button type="button" className={styles.ghostActionBtn} disabled={!settled || mounting || revising}
            aria-expanded={revisionOpen} aria-controls={revisionOpen ? "page-lab-revision" : undefined} onClick={() => setRevisionOpen(open => !open)}>
            让 AI 修改
          </button>
        )}
        {previousLab && (
          <button type="button" className={styles.ghostActionBtn} disabled={mounting || revising} onClick={restorePrevious}>
            回到上一版
          </button>
        )}
        {!waiting && (
          <button type="button" className={styles.ghostActionBtn} disabled={mounting || revising || !settled} onClick={regenerate}>
            重新生成
          </button>
        )}
        <button type="button" className={styles.closeActionBtn} onClick={onClose} aria-label="关闭剧场" autoFocus>
          ×
        </button>
      </div>
    </header>
    {revisionOpen && (
      <form id="page-lab-revision" className={styles.revisionForm} onSubmit={event => { event.preventDefault(); void revise(); }}>
        <label htmlFor="page-lab-feedback">你想修改哪里？</label>
        <textarea id="page-lab-feedback" ref={feedbackInput} rows={3} maxLength={1000}
          value={feedback} readOnly={revising} onChange={event => setFeedback(event.currentTarget.value)}
          placeholder="例如：保留现有布局，把单端点改成双端点，右侧显示区间概率。" />
        <div className={styles.actions}>
          <button type="submit" className={styles.primaryActionBtn} disabled={revising || mounting || !feedback.trim()}>
            {revising ? '正在修改…' : '生成修改版'}
          </button>
          {revising && <span role="status">{revisionStatus}</span>}
        </div>
      </form>
    )}
    {error && (
      <div className={styles.bannerError} role="alert">
        <span>{error}</span>
      </div>
    )}
    {mounted && (
      <div className={styles.bannerOk} role="status">
        <span>已挂载到第 {pageNo} 页 PPT，关闭剧场即可在画布上直接操作与调节。</span>
        <button type="button" className={styles.bannerCloseBtn} onClick={onClose}>
          关闭并查看本页
        </button>
      </div>
    )}
    <div className={styles.columns}>
      <figure className={styles.source}>
        <figcaption>第 {pageNo} 页原稿</figcaption>
        {imageUrl && !imageFailed ? (
          <img src={imageUrl} alt={`第 ${pageNo} 页原稿：${title}`} onError={() => setImageFailed(true)} />
        ) : (
          <p>{title}{imageFailed && ' · 原稿图片暂时无法加载'}</p>
        )}
      </figure>
      <section className={styles.stageCol} aria-label="AI 实验">
        {waiting && (
          <div className={styles.progress} role="status">
            <div className={styles.progressHead}>
              <strong>{stageMessage || '正在构建本页交互实验'}</strong>
              <span>已用 {elapsed}s</span>
            </div>
            <ol>
              {stages.map((label, index) => (
                <li key={label} aria-current={stage === index + 1 ? 'step' : undefined} data-complete={stage > index + 1}>
                  {label}
                </li>
              ))}
            </ol>
          </div>
        )}
        {lab && <StagePlayer key={lab.content_hash} lab={lab} />}
        {lab?.summary && <p className={styles.labSummary}>{lab.summary}</p>}
      </section>
    </div>
    {lab && <VerificationReportCard lab={lab} />}
  </dialog>;
}
