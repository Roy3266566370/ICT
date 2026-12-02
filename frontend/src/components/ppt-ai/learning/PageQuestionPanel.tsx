import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import Markdown from 'react-markdown';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import { errorMessage } from '@/api/client';
import {
  askPageQuestionStream,
  preparePageQuestion,
  type PageQuestionAnswer,
  type PageQuestionContext,
} from '@/api/pptAI';
import {
  executePageExperimentActions,
  formatParamValue,
  getLastExperimentActionSummary,
  listPageExperiments,
  resetAllPageExperiments,
  subscribePageExperiments,
  type AppliedExperimentAction,
  type PageExperimentParam,
  type PageExperimentState,
  type RejectedExperimentAction,
} from './pageExperimentBridge';
import { parseLocalExperimentCommand } from './localCommandParser';
import { normalizeMathMarkdown } from './normalizeMathMarkdown';
import styles from './LearningPanel.module.css';

interface Props {
  materialId: string;
  pageNo: number;
  expanded?: boolean;
  onToggleExpand?: () => void;
  onJumpPage?: (targetPageNo: number) => void;
  onClose: () => void;
}

interface ConversationTurn extends PageQuestionAnswer {
  id: number;
  question: string;
  appliedActions: AppliedExperimentAction[];
  rejectedActions: RejectedExperimentAction[];
  undoActions?: () => void;
  reverted?: boolean;
  streaming?: boolean;
  stopped?: boolean;
  localOnly?: boolean;
  errorMessage?: string;
}

interface PersistedTurn {
  id: number;
  question: string;
  answer: string;
  pages: number[];
  appliedActions?: AppliedExperimentAction[];
  rejectedActions?: RejectedExperimentAction[];
  degraded_text_only?: boolean;
  cached?: boolean;
  localOnly?: boolean;
  stopped?: boolean;
}

const MAX_PERSISTED_TURNS = 20;
const MAX_COMPOSER_HEIGHT = 136; // 约 6 行高度

function storageKey(materialId: string, pageNo: number): string {
  return `wanxiang.pageQa.v1:${materialId}:${pageNo}`;
}

function loadPersistedTurns(materialId: string, pageNo: number): ConversationTurn[] {
  try {
    const raw = window.localStorage.getItem(storageKey(materialId, pageNo));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is PersistedTurn => Boolean(item && typeof item.question === 'string'))
      .slice(-MAX_PERSISTED_TURNS)
      .map((item, idx) => ({
        id: typeof item.id === 'number' ? item.id : idx + 1,
        question: item.question,
        answer: typeof item.answer === 'string' ? item.answer : '',
        pages: Array.isArray(item.pages) ? item.pages.filter((n) => typeof n === 'number') : [],
        appliedActions: Array.isArray(item.appliedActions) ? item.appliedActions : [],
        rejectedActions: Array.isArray(item.rejectedActions) ? item.rejectedActions : [],
        degraded_text_only: Boolean(item.degraded_text_only),
        cached: Boolean(item.cached),
        localOnly: Boolean(item.localOnly),
        stopped: Boolean(item.stopped),
        reverted: false,
      }));
  } catch {
    return [];
  }
}

function savePersistedTurns(materialId: string, pageNo: number, turns: ConversationTurn[]): void {
  try {
    const stable: PersistedTurn[] = turns
      .filter((t) => !t.streaming && !t.errorMessage && (t.answer.trim() || t.appliedActions.length > 0))
      .slice(-MAX_PERSISTED_TURNS)
      .map((t) => ({
        id: t.id,
        question: t.question,
        answer: t.answer,
        pages: t.pages,
        appliedActions: t.appliedActions,
        rejectedActions: t.rejectedActions,
        degraded_text_only: t.degraded_text_only,
        cached: t.cached,
        localOnly: t.localOnly,
        stopped: t.stopped,
      }));
    if (stable.length === 0) {
      window.localStorage.removeItem(storageKey(materialId, pageNo));
    } else {
      window.localStorage.setItem(storageKey(materialId, pageNo), JSON.stringify(stable));
    }
  } catch {
    /* 忽略隐私模式或配额超限异常 */
  }
}

function stepForQuickParam(param: PageExperimentParam): number {
  if (typeof param.step === 'number' && Number.isFinite(param.step) && param.step > 0) {
    if (typeof param.min === 'number' && typeof param.max === 'number' && param.max > param.min) {
      const range = param.max - param.min;
      const coarse = range / 10;
      return coarse > param.step * 2 ? Number((Math.round(coarse / param.step) * param.step).toFixed(4)) : param.step;
    }
    return param.step;
  }
  if (typeof param.min === 'number' && typeof param.max === 'number' && param.max > param.min) {
    return Number(((param.max - param.min) / 10).toFixed(4));
  }
  return 1;
}

export function PageQuestionPanel({
  materialId,
  pageNo,
  expanded = false,
  onToggleExpand,
  onJumpPage,
  onClose,
}: Props) {
  const [context, setContext] = useState<PageQuestionContext | null>(null);
  const [prepareError, setPrepareError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [question, setQuestion] = useState('');
  const [turns, setTurns] = useState<ConversationTurn[]>(() => loadPersistedTurns(materialId, pageNo));
  const [busy, setBusy] = useState(false);
  const [copiedId, setCopiedId] = useState<number | null>(null);
  const [experiments, setExperiments] = useState<PageExperimentState[]>(() => listPageExperiments());
  const [quickNotice, setQuickNotice] = useState('');

  const inputRef = useRef<HTMLTextAreaElement>(null);
  const answerRequest = useRef<AbortController | null>(null);
  const latestRef = useRef<HTMLDivElement>(null);
  const turnsRef = useRef(turns);
  turnsRef.current = turns;
  const turnSeq = useRef(turns.reduce((max, item) => Math.max(max, item.id), 0));

  const hasImage = Boolean(context?.pages.some((page) => page.has_image));
  const readyForQa = Boolean(context);

  useEffect(() => {
    const sync = () => setExperiments(listPageExperiments());
    sync();
    return subscribePageExperiments(sync);
  }, [materialId, pageNo]);

  useEffect(() => {
    const request = new AbortController();
    preparePageQuestion(materialId, pageNo, request.signal).then(
      (value) => {
        if (!request.signal.aborted) setContext(value);
      },
      (reason) => {
        if (!request.signal.aborted) setPrepareError(errorMessage(reason));
      },
    );
    return () => request.abort();
  }, [materialId, pageNo, attempt]);

  useEffect(() => {
    savePersistedTurns(materialId, pageNo, turns);
  }, [materialId, pageNo, turns]);

  useEffect(() => () => answerRequest.current?.abort(), []);
  useEffect(() => {
    latestRef.current?.scrollIntoView({ block: 'nearest' });
  }, [turns, busy]);

  // 输入框自适应高度（1 行起，最高约 6 行）
  const resizeComposer = useCallback(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const nextHeight = Math.min(MAX_COMPOSER_HEIGHT, Math.max(24, el.scrollHeight));
    el.style.height = `${nextHeight}px`;
    el.style.overflowY = el.scrollHeight > MAX_COMPOSER_HEIGHT ? 'auto' : 'hidden';
  }, []);

  useLayoutEffect(() => {
    resizeComposer();
  }, [question, resizeComposer]);

  const starterPrompts = useMemo(() => {
    const fromBackend = (context?.suggested_questions || [])
      .filter((item) => item && item.question)
      .map((item) => ({
        kind: item.kind === 'experiment' ? ('control' as const) : ('learn' as const),
        label: item.label || item.question,
        text: item.question,
      }));

    const out = [...fromBackend];
    const first = experiments[0];
    if (first && !out.some((item) => item.kind === 'control')) {
      const firstParam = first.params[0];
      const firstPreset = first.presets[0];
      if (firstPreset) {
        out.unshift({
          kind: 'control',
          label: `切到「${firstPreset.label}」并讲解`,
          text: `把「${first.title}」切换到预设「${firstPreset.label}」，并解释现象变化`,
        });
      } else if (firstParam) {
        out.unshift({
          kind: 'control',
          label: `调大「${firstParam.label}」看变化`,
          text: `把「${firstParam.label}」调大一点，并解释图像和结果怎么变？`,
        });
      }
    }

    if (out.length === 0) {
      out.push(
        { kind: 'learn', label: '总结本页核心知识点', text: '这页最重要的知识点和结论是什么？' },
        { kind: 'learn', label: '读懂本页图示与公式', text: '这页的图或公式该怎么理解？' },
      );
    }
    return out.slice(0, 4);
  }, [context?.suggested_questions, experiments]);

  const retryPrepare = () => {
    setContext(null);
    setPrepareError('');
    setAttempt((previous) => previous + 1);
  };

  const stopGeneration = useCallback(() => {
    if (!answerRequest.current) return;
    answerRequest.current.abort();
    answerRequest.current = null;
    setBusy(false);
    setTurns((previous) =>
      previous.map((turn) =>
        turn.streaming
          ? {
              ...turn,
              streaming: false,
              stopped: true,
              answer: turn.answer || '已停止生成。',
            }
          : turn,
      ),
    );
  }, []);

  const executeQuestion = useCallback(
    async (rawText: string, options?: { replaceTurnId?: number; clearComposer?: boolean }) => {
      const text = rawText.trim();
      if (!text || answerRequest.current) return;

      if (options?.clearComposer) {
        setQuestion('');
      }
      setQuickNotice('');

      const liveExperiments = listPageExperiments();

      // 1. 本地零延迟指令解析（先拦截明确实验操作）
      const localMatch = parseLocalExperimentCommand(text, liveExperiments);
      let preAppliedActions: AppliedExperimentAction[] = [];
      let preRejectedActions: RejectedExperimentAction[] = [];
      let preUndo: (() => void) | undefined;

      if (localMatch) {
        if (localMatch.actions.length > 0) {
          const batch = executePageExperimentActions(localMatch.actions);
          preAppliedActions = batch.applied;
          preRejectedActions = [...(localMatch.rejected || []), ...batch.rejected];
          if (batch.applied.length > 0) preUndo = batch.undo;
        } else if (localMatch.rejected?.length) {
          preRejectedActions = localMatch.rejected;
        }

        // 纯指令无需调大模型：零延迟直接呈现结果卡片
        if (!localMatch.needsExplanation) {
          const targetId = options?.replaceTurnId ?? ++turnSeq.current;
          const replyText =
            preAppliedActions.length > 0
              ? localMatch.localReply || `已完成本页实验调节：${preAppliedActions.map((a) => a.description).join('；')}。`
              : preRejectedActions.length > 0
                ? preRejectedActions.map((r) => r.reason).join('；')
                : '未匹配到可执行的实验调节操作。';
          const localTurn: ConversationTurn = {
            id: targetId,
            question: text,
            answer: replyText,
            pages: [],
            appliedActions: preAppliedActions,
            rejectedActions: preRejectedActions,
            undoActions: preUndo,
            reverted: false,
            localOnly: true,
            streaming: false,
          };
          setTurns((previous) =>
            options?.replaceTurnId
              ? previous.map((t) => (t.id === options.replaceTurnId ? localTurn : t))
              : [...previous, localTurn],
          );
          return;
        }
      }

      if (!readyForQa) return;

      // 2. 准备流式对话轮次（立即创建卡片，边收边渲染）
      const replaceId = options?.replaceTurnId;
      const turnId = replaceId ?? ++turnSeq.current;
      const historySource =
        replaceId !== undefined
          ? turnsRef.current.filter((t) => t.id < replaceId && !t.errorMessage && t.answer.trim())
          : turnsRef.current.filter((t) => !t.errorMessage && t.answer.trim());
      const historyPayload = historySource.slice(-4).map((t) => ({ question: t.question, answer: t.answer }));

      const placeholderTurn: ConversationTurn = {
        id: turnId,
        question: text,
        answer: '',
        pages: [],
        appliedActions: preAppliedActions,
        rejectedActions: preRejectedActions,
        undoActions: preUndo,
        reverted: false,
        streaming: true,
        stopped: false,
        errorMessage: undefined,
      };

      setTurns((previous) =>
        options?.replaceTurnId
          ? previous.map((t) => (t.id === options.replaceTurnId ? placeholderTurn : t))
          : [...previous, placeholderTurn],
      );

      const request = new AbortController();
      answerRequest.current = request;
      setBusy(true);

      let turnUndo = preUndo;
      let actionsAppliedInStream = preAppliedActions.length > 0;
      const latestExpsAfterLocal = listPageExperiments();
      const localSummaryLines = preAppliedActions.map((act) => `【${act.title}】${act.description}`);

      try {
        const finalAnswer = await askPageQuestionStream(
          materialId,
          pageNo,
          text,
          historyPayload,
          request.signal,
          {
            onActions: ({ actions, rejected_actions }) => {
              if (request.signal.aborted) return;
              let appliedNow: AppliedExperimentAction[] = [];
              let rejectedNow: RejectedExperimentAction[] = [...(rejected_actions || [])];
              if (actions.length > 0 && !actionsAppliedInStream) {
                const batch = executePageExperimentActions(actions);
                appliedNow = batch.applied;
                rejectedNow = [...rejectedNow, ...batch.rejected];
                if (batch.applied.length > 0) {
                  actionsAppliedInStream = true;
                  turnUndo = batch.undo;
                }
              }
              setTurns((previous) =>
                previous.map((turn) =>
                  turn.id === turnId
                    ? {
                        ...turn,
                        appliedActions: appliedNow.length > 0 ? [...turn.appliedActions, ...appliedNow] : turn.appliedActions,
                        rejectedActions: rejectedNow.length > 0 ? [...turn.rejectedActions, ...rejectedNow] : turn.rejectedActions,
                        undoActions: turnUndo ?? turn.undoActions,
                      }
                    : turn,
                ),
              );
            },
            onDelta: (chunk) => {
              if (request.signal.aborted) return;
              setTurns((previous) =>
                previous.map((turn) =>
                  turn.id === turnId ? { ...turn, answer: turn.answer + chunk } : turn,
                ),
              );
            },
          },
          latestExpsAfterLocal,
          {
            lastUserAction: getLastExperimentActionSummary(),
            appliedLocalActions: localSummaryLines.length > 0 ? localSummaryLines : undefined,
          },
        );

        if (request.signal.aborted) return;

        // 兜底：若 done 中携带了未在 actions 事件执行过的动作
        let extraApplied: AppliedExperimentAction[] = [];
        let extraRejected: RejectedExperimentAction[] = [];
        if (!actionsAppliedInStream && finalAnswer.actions && finalAnswer.actions.length > 0) {
          const batch = executePageExperimentActions(finalAnswer.actions);
          extraApplied = batch.applied;
          extraRejected = batch.rejected;
          if (batch.applied.length > 0) turnUndo = batch.undo;
        }

        setTurns((previous) =>
          previous.map((turn) => {
            if (turn.id !== turnId) return turn;
            const mergedRejected = [
              ...turn.rejectedActions,
              ...(finalAnswer.rejected_actions || []).filter(
                (r) => !turn.rejectedActions.some((e) => e.reason === r.reason),
              ),
              ...extraRejected,
            ];
            return {
              ...turn,
              answer: finalAnswer.answer || turn.answer,
              pages: finalAnswer.pages,
              degraded_text_only: finalAnswer.degraded_text_only,
              cached: finalAnswer.cached,
              appliedActions: extraApplied.length ? [...turn.appliedActions, ...extraApplied] : turn.appliedActions,
              rejectedActions: mergedRejected,
              undoActions: turnUndo ?? turn.undoActions,
              streaming: false,
              stopped: false,
              errorMessage: undefined,
            };
          }),
        );
      } catch (reason) {
        if (request.signal.aborted) return;
        const msg = errorMessage(reason);
        setTurns((previous) =>
          previous.map((turn) =>
            turn.id === turnId
              ? {
                  ...turn,
                  streaming: false,
                  errorMessage: msg,
                }
              : turn,
          ),
        );
      } finally {
        if (answerRequest.current === request) {
          answerRequest.current = null;
        }
        if (!request.signal.aborted) setBusy(false);
      }
    },
    [materialId, pageNo, readyForQa],
  );

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (busy || !question.trim()) return;
    void executeQuestion(question, { clearComposer: true });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (!busy && question.trim()) {
        void executeQuestion(question, { clearComposer: true });
      }
    }
  };

  const handleUndoTurn = (turnId: number) => {
    setTurns((previous) =>
      previous.map((turn) => {
        if (turn.id !== turnId || turn.reverted || !turn.undoActions) return turn;
        turn.undoActions();
        return { ...turn, reverted: true };
      }),
    );
  };

  const handleCopyTurn = async (turn: ConversationTurn) => {
    try {
      await navigator.clipboard.writeText(turn.answer);
      setCopiedId(turn.id);
      window.setTimeout(() => setCopiedId((cur) => (cur === turn.id ? null : cur)), 1500);
    } catch {
      /* 忽略剪贴板权限限制 */
    }
  };

  const handleClearConversation = () => {
    stopGeneration();
    setTurns([]);
    setQuickNotice('');
    try {
      window.localStorage.removeItem(storageKey(materialId, pageNo));
    } catch {
      /* ignore */
    }
  };

  const handleCompareSwitch = (turnId: number, actionIdx: number, nodeId: string, variantIdx: number) => {
    const targetTurn = turnsRef.current.find((t) => t.id === turnId);
    const targetAct = targetTurn?.appliedActions[actionIdx];
    const variant = targetAct?.compareVariants?.[variantIdx];
    if (!variant) return;
    executePageExperimentActions([{ node_id: nodeId, type: 'set_params', params: variant.params, summary: variant.label }]);
    setTurns((previous) =>
      previous.map((turn) => {
        if (turn.id !== turnId) return turn;
        return {
          ...turn,
          appliedActions: turn.appliedActions.map((act, idx) =>
            idx === actionIdx ? { ...act, activeVariantIndex: variantIdx } : act,
          ),
        };
      }),
    );
  };

  // 常驻快捷调节栏操作
  const primaryExp = experiments[0] ?? null;
  const quickParams = useMemo(() => (primaryExp ? primaryExp.params.slice(0, 2) : []), [primaryExp]);

  const runQuickAction = (
    action: Parameters<typeof executePageExperimentActions>[0][number],
    noticeText?: string,
  ) => {
    const batch = executePageExperimentActions([action]);
    if (batch.applied.length > 0 && noticeText) {
      setQuickNotice(noticeText);
    }
  };

  const handleQuickReset = () => {
    const batch = resetAllPageExperiments();
    if (batch.applied.length > 0) {
      setQuickNotice(`已重置 ${batch.applied.length} 个本页实验`);
    }
  };

  const placeholder =
    experiments.length > 0
      ? '问问这页，或说“把角度调到 45°”'
      : '问问这页的图、公式或核心结论';

  return (
    <div className={`${styles.panel} ${styles.pageQuestion}`}>
      <header className={styles.head}>
        <div className={styles.pqHeadCopy}>
          <div className={styles.pqMetaRow}>
            <span className={styles.pageMarker}>第 {pageNo} 页</span>
            <span className={styles.pqStatusPill} data-ready={Boolean(context) || undefined} role="status">
              <i aria-hidden="true" />
              {prepareError
                ? '上下文读取失败'
                : context
                  ? `已读取 ${context.pages.map((p) => `P${p.page_no}`).join(' / ')}`
                  : '正在读取页面…'}
            </span>
          </div>
          <h2>本页学习</h2>
          <p className={styles.pqSubtitle}>
            {experiments.length > 0 ? 'AI 助教 · 流式答疑 & 零延迟操控实验' : 'AI 助教 · 结合原稿与公式流式答疑'}
          </p>
        </div>
        <div className={styles.pqHeadActions}>
          {turns.length > 0 && (
            <button
              type="button"
              className={styles.pqTextBtn}
              onClick={handleClearConversation}
              title="清空本页保存的对话记录"
            >
              清空对话
            </button>
          )}
          {onToggleExpand && (
            <button
              type="button"
              className={styles.pqIconBtn}
              onClick={onToggleExpand}
              aria-label={expanded ? '缩小本页学习窗口' : '放大本页学习窗口'}
              title={expanded ? '还原宽度' : '放大窗口'}
            >
              {expanded ? '⤡' : '⤢'}
            </button>
          )}
          <button type="button" className={styles.close} onClick={onClose} aria-label="关闭本页学习" title="关闭">
            ×
          </button>
        </div>
      </header>

      <div className={styles.body}>
        {prepareError && (
          <div className={styles.pqNoticeCard}>
            <p className={styles.error} role="alert">{prepareError}</p>
            <button type="button" className={styles.ghost} onClick={retryPrepare}>重新读取</button>
          </div>
        )}
        {context && !hasImage && (
          <p className={styles.hint}>
            本页暂未生成课件底图，将结合课件文字与挂载实验直接作答。
          </p>
        )}
        {context && hasImage && context.pages.some((page) => !page.has_image) && (
          <p className={styles.hint}>
            第 {context.pages.filter((page) => !page.has_image).map((page) => page.page_no).join('、')} 页暂无底图，将结合该页文字作答。
          </p>
        )}

        {readyForQa && !turns.length && !busy && (
          <section className={styles.questionStarter}>
            <div className={styles.pqStarterHead}>
              <h3>从这页开始</h3>
              <p>
                {experiments.length > 0
                  ? '直接提问原稿原理，或一句话秒控实验参数、预设与播放进度。'
                  : '点选本页定制问题，或在底部输入你想弄懂的知识点。'}
              </p>
            </div>
            <div className={styles.pqPromptList}>
              {starterPrompts.map((prompt) => (
                <button
                  type="button"
                  key={prompt.text}
                  className={prompt.kind === 'control' ? styles.pqPromptControl : styles.pqPromptLearn}
                  onClick={() => void executeQuestion(prompt.text)}
                >
                  <span className={styles.pqPromptIcon} aria-hidden="true">
                    {prompt.kind === 'control' ? '⚡' : '✦'}
                  </span>
                  <span className={styles.pqPromptText}>{prompt.label}</span>
                  <span className={styles.pqPromptArrow} aria-hidden="true">↗</span>
                </button>
              ))}
            </div>
          </section>
        )}

        <div className={styles.pqThread} aria-live="polite">
          {turns.map((turn) => (
            <article className={styles.pqTurnGroup} key={turn.id}>
              <div className={styles.pqUserRow}>
                <div className={styles.pqUserBubble}>{turn.question}</div>
              </div>
              <section className={styles.pqAiCard} data-streaming={turn.streaming || undefined}>
                <header className={styles.pqAiHead}>
                  <span className={styles.pqAiBadge}>
                    {turn.localOnly ? '⚡ 本地秒执行' : '✦ 万象 AI 助教'}
                    {turn.cached && <em className={styles.pqMetaTag}>秒答缓存</em>}
                    {turn.degraded_text_only && <em className={styles.pqMetaTag}>文本模式</em>}
                  </span>
                  {turn.pages.length > 0 && (
                    <div className={styles.pqPageCiteGroup} aria-label="引用课件页码">
                      <span className={styles.pqCitePrefix}>依据</span>
                      {turn.pages.map((p) =>
                        onJumpPage ? (
                          <button
                            key={p}
                            type="button"
                            className={styles.pqPageCiteBtn}
                            onClick={() => onJumpPage(p)}
                            title={`跳转到第 ${p} 页并高亮`}
                          >
                            第 {p} 页
                          </button>
                        ) : (
                          <span key={p} className={styles.pqPageCite}>第 {p} 页</span>
                        ),
                      )}
                    </div>
                  )}
                </header>

                {turn.appliedActions.length > 0 && (
                  <div className={styles.pqActionBox} data-reverted={turn.reverted || undefined}>
                    <div className={styles.pqActionHead}>
                      <span>{turn.reverted ? '↺ 已还原此次实验调整' : '⚡ 已自动操控本页实验'}</span>
                      {turn.undoActions && (
                        <button
                          type="button"
                          className={styles.pqUndoBtn}
                          disabled={turn.reverted}
                          onClick={() => handleUndoTurn(turn.id)}
                        >
                          {turn.reverted ? '已还原' : '撤销'}
                        </button>
                      )}
                    </div>
                    <div className={styles.pqDiffChips}>
                      {turn.appliedActions.map((act, idx) => (
                        <div key={`${act.node_id}-${idx}`} className={styles.pqActionItem}>
                          {act.diffs && act.diffs.length > 0 ? (
                            <div className={styles.pqChipRow}>
                              {act.diffs.map((diff) => (
                                <span key={`${act.node_id}-${diff.key}`} className={styles.pqDiffChip}>
                                  <b>{diff.label}</b>
                                  <i>{formatParamValue(diff.before, diff.unit)}</i>
                                  <span aria-hidden="true">→</span>
                                  <strong>{formatParamValue(diff.after, diff.unit)}</strong>
                                </span>
                              ))}
                            </div>
                          ) : (
                            <span className={styles.pqActionDesc}>
                              <strong>{act.title}</strong>：{act.description}
                            </span>
                          )}
                          {act.compareVariants && act.compareVariants.length >= 2 && (
                            <div className={styles.pqCompareBar} role="group" aria-label="参数方案对比切换">
                              {act.compareVariants.map((variant, vIdx) => (
                                <button
                                  key={variant.label}
                                  type="button"
                                  className={styles.pqCompareBtn}
                                  data-active={act.activeVariantIndex === vIdx || undefined}
                                  onClick={() => handleCompareSwitch(turn.id, idx, act.node_id, vIdx)}
                                >
                                  {variant.label}
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {turn.rejectedActions.length > 0 && (
                  <div className={styles.pqRejectedBox} role="status">
                    <div className={styles.pqRejectedHead}>
                      <span>⚠ 部分实验指令未生效</span>
                    </div>
                    <ul className={styles.pqRejectedList}>
                      {turn.rejectedActions.map((item, idx) => (
                        <li key={`${item.node_id}-${idx}`}>{item.reason}</li>
                      ))}
                    </ul>
                  </div>
                )}

                {turn.errorMessage ? (
                  <div className={styles.pqTurnError} role="alert">
                    <p>{turn.errorMessage}</p>
                    <button
                      type="button"
                      className={styles.pqRetryBtn}
                      disabled={busy}
                      onClick={() => void executeQuestion(turn.question, { replaceTurnId: turn.id })}
                    >
                      ↻ 重试
                    </button>
                  </div>
                ) : turn.answer ? (
                  <div className={styles.qaAnswer}>
                    <Markdown
                      remarkPlugins={[remarkMath]}
                      rehypePlugins={[rehypeKatex]}
                      skipHtml
                      disallowedElements={['img']}
                    >
                      {normalizeMathMarkdown(turn.answer)}
                    </Markdown>
                    {turn.streaming && <span className={styles.pqStreamCursor} aria-hidden="true" />}
                  </div>
                ) : (
                  <div className={styles.pqStreamPlaceholder} role="status">
                    <span className={styles.pqPulse} aria-hidden="true" />
                    <span>{experiments.length > 0 ? '正在结合页面与实验生成讲解…' : '正在流式生成回答…'}</span>
                  </div>
                )}

                <footer className={styles.pqTurnFoot}>
                  {turn.streaming ? (
                    <button type="button" className={styles.pqFootBtnDanger} onClick={stopGeneration}>
                      ■ 停止生成
                    </button>
                  ) : (
                    <>
                      {turn.answer && (
                        <button
                          type="button"
                          className={styles.pqFootBtn}
                          onClick={() => void handleCopyTurn(turn)}
                        >
                          {copiedId === turn.id ? '✓ 已复制' : '复制'}
                        </button>
                      )}
                      <button
                        type="button"
                        className={styles.pqFootBtn}
                        disabled={busy}
                        onClick={() => void executeQuestion(turn.question, { replaceTurnId: turn.id })}
                      >
                        ↻ 重新生成
                      </button>
                      {turn.stopped && <span className={styles.pqStoppedTag}>已停止</span>}
                    </>
                  )}
                </footer>
              </section>
            </article>
          ))}
          <div ref={latestRef} />
        </div>
      </div>

      {/* 输入框上方常驻快捷调节栏（当前页挂载或剧场打开了实验时自动出现） */}
      {primaryExp && (
        <div className={styles.pqQuickDock} aria-label="实验快捷调节栏">
          <div className={styles.pqQuickRow}>
            <span className={styles.pqQuickTitle} title={primaryExp.title}>
              {primaryExp.kind === 'workshop_plugin' ? '🎛' : '✦'} {primaryExp.title}
            </span>
            <div className={styles.pqQuickControls}>
              {primaryExp.has_timeline && (
                <button
                  type="button"
                  className={styles.pqQuickChipBtn}
                  onClick={() =>
                    runQuickAction(
                      { node_id: primaryExp.node_id, type: primaryExp.playing ? 'pause' : 'play' },
                      primaryExp.playing ? '已暂停动画' : '开始播放',
                    )
                  }
                >
                  {primaryExp.playing ? '❚❚ 暂停' : '▶ 播放'}
                </button>
              )}
              {primaryExp.presets.slice(0, 3).map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  className={styles.pqQuickChipBtn}
                  onClick={() =>
                    runQuickAction(
                      { node_id: primaryExp.node_id, type: 'apply_preset', preset_id: preset.id },
                      `已切换预设「${preset.label}」`,
                    )
                  }
                >
                  {preset.label}
                </button>
              ))}
              <button
                type="button"
                className={styles.pqQuickChipBtn}
                onClick={handleQuickReset}
                title="重置所有实验参数"
              >
                ↺ 重置
              </button>
            </div>
          </div>

          {quickParams.length > 0 && (
            <div className={styles.pqQuickParams}>
              {quickParams.map((param) => {
                const step = stepForQuickParam(param);
                return (
                  <div key={`${primaryExp.node_id}-${param.key}`} className={styles.pqStepper}>
                    <span className={styles.pqStepperLabel} title={param.label}>
                      {param.label}
                    </span>
                    <button
                      type="button"
                      className={styles.pqStepBtn}
                      aria-label={`减小 ${param.label}`}
                      onClick={() =>
                        runQuickAction({
                          node_id: primaryExp.node_id,
                          type: 'adjust_params',
                          deltas: { [param.key]: -step },
                        })
                      }
                    >
                      −
                    </button>
                    <output className={styles.pqStepperVal}>{formatParamValue(param.value, param.unit)}</output>
                    <button
                      type="button"
                      className={styles.pqStepBtn}
                      aria-label={`增大 ${param.label}`}
                      onClick={() =>
                        runQuickAction({
                          node_id: primaryExp.node_id,
                          type: 'adjust_params',
                          deltas: { [param.key]: step },
                        })
                      }
                    >
                      +
                    </button>
                  </div>
                );
              })}
            </div>
          )}
          {quickNotice && (
            <p className={styles.pqQuickNotice} role="status">{quickNotice}</p>
          )}
        </div>
      )}

      <form className={styles.qaForm} onSubmit={submit}>
        <div className={styles.pqComposer}>
          <textarea
            ref={inputRef}
            rows={1}
            maxLength={2000}
            value={question}
            aria-label="你的问题或实验操控指令"
            onKeyDown={handleKeyDown}
            onChange={(event) => setQuestion(event.target.value)}
            placeholder={placeholder}
          />
          {busy ? (
            <button
              type="button"
              className={styles.pqStopBtn}
              onClick={stopGeneration}
              title="停止当前流式回答"
            >
              ■ 停止
            </button>
          ) : (
            <button
              type="submit"
              className={styles.pqSendBtn}
              title="Enter 发送 · Shift+Enter 换行"
              disabled={!question.trim() || (!readyForQa && experiments.length === 0)}
            >
              发送 ↗
            </button>
          )}
        </div>
      </form>
    </div>
  );
}
