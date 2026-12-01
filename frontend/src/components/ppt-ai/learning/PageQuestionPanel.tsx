import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import Markdown from 'react-markdown';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import { errorMessage } from '@/api/client';
import {
  askPageQuestion,
  preparePageQuestion,
  type PageQuestionAnswer,
  type PageQuestionContext,
} from '@/api/pptAI';
import {
  executePageExperimentActions,
  listPageExperiments,
  resetAllPageExperiments,
  subscribePageExperiments,
  type AppliedExperimentAction,
  type PageExperimentState,
} from './pageExperimentBridge';
import { normalizeMathMarkdown } from './normalizeMathMarkdown';
import styles from './LearningPanel.module.css';

interface Props {
  materialId: string;
  pageNo: number;
  expanded?: boolean;
  onToggleExpand?: () => void;
  onClose: () => void;
}

interface ConversationTurn extends PageQuestionAnswer {
  id: number;
  question: string;
  appliedActions: AppliedExperimentAction[];
  undoActions?: () => void;
  reverted?: boolean;
}

export function PageQuestionPanel({ materialId, pageNo, expanded = false, onToggleExpand, onClose }: Props) {
  const [context, setContext] = useState<PageQuestionContext | null>(null);
  const [prepareError, setPrepareError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [question, setQuestion] = useState('');
  const [turns, setTurns] = useState<ConversationTurn[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [experiments, setExperiments] = useState<PageExperimentState[]>(() => listPageExperiments());
  const [resetNotice, setResetNotice] = useState('');
  const input = useRef<HTMLTextAreaElement>(null);
  const answerRequest = useRef<AbortController | null>(null);
  const latest = useRef<HTMLDivElement>(null);
  const turnSeq = useRef(0);
  const hasImage = context?.pages.some((page) => page.has_image);

  useEffect(() => {
    const sync = () => setExperiments(listPageExperiments());
    sync();
    return subscribePageExperiments(sync);
  }, [materialId, pageNo]);

  useEffect(() => {
    const request = new AbortController();
    preparePageQuestion(materialId, pageNo, request.signal).then(
      (value) => { if (!request.signal.aborted) setContext(value); },
      (reason) => { if (!request.signal.aborted) setPrepareError(errorMessage(reason)); },
    );
    return () => request.abort();
  }, [materialId, pageNo, attempt]);

  useEffect(() => () => answerRequest.current?.abort(), []);
  useEffect(() => { latest.current?.scrollIntoView({ block: 'nearest' }); }, [turns, busy]);

  const starterPrompts = useMemo(() => {
    const base = [
      { kind: 'learn' as const, text: '这页最重要的知识点是什么？' },
      { kind: 'learn' as const, text: '这页的图或公式该怎么理解？' },
    ];
    const first = experiments[0];
    if (!first) return base;
    const controlPrompts: Array<{ kind: 'control'; text: string }> = [];
    const firstParam = first.params[0];
    if (first.presets.length > 0) {
      controlPrompts.push({
        kind: 'control',
        text: `帮我切换「${first.title}」的典型预设，并对比解释现象变化`,
      });
    } else if (firstParam) {
      controlPrompts.push({
        kind: 'control',
        text: `帮我把「${first.title}」的 ${firstParam.label} 调到更有代表性的数值，演示并解释变化`,
      });
    }
    if (first.has_timeline) {
      controlPrompts.push({
        kind: 'control',
        text: `把「${first.title}」时间轴调到 50%，讲解当前中间态的含义`,
      });
    } else if (controlPrompts.length < 2) {
      controlPrompts.push({
        kind: 'control',
        text: `结合「${first.title}」当前参数值，解释图像现在呈现的状态`,
      });
    }
    return [...base, ...controlPrompts.slice(0, 2)];
  }, [experiments]);

  const retry = () => {
    setContext(null);
    setPrepareError('');
    setAttempt((previous) => previous + 1);
  };

  const sendQuestion = async (rawText: string) => {
    const text = rawText.trim();
    if (!hasImage || !text || answerRequest.current) return;
    const request = new AbortController();
    answerRequest.current = request;
    setError('');
    setResetNotice('');
    setBusy(true);
    try {
      const liveExperiments = listPageExperiments();
      const answer = await askPageQuestion(
        materialId,
        pageNo,
        text,
        turns.slice(-4).map((turn) => ({ question: turn.question, answer: turn.answer })),
        request.signal,
        liveExperiments,
      );
      if (request.signal.aborted) return;

      let appliedActions: AppliedExperimentAction[] = [];
      let undoActions: (() => void) | undefined;
      if (answer.actions && answer.actions.length > 0) {
        const batch = executePageExperimentActions(answer.actions);
        appliedActions = batch.applied;
        if (batch.applied.length > 0) undoActions = batch.undo;
      }

      turnSeq.current += 1;
      setTurns((previous) => [
        ...previous,
        {
          ...answer,
          id: turnSeq.current,
          question: text,
          appliedActions,
          undoActions,
          reverted: false,
        },
      ]);
      setQuestion('');
    } catch (reason) {
      if (!request.signal.aborted) setError(errorMessage(reason));
    } finally {
      answerRequest.current = null;
      if (!request.signal.aborted) setBusy(false);
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void sendQuestion(question);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (hasImage && question.trim() && !busy) void sendQuestion(question);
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

  const handleQuickReset = () => {
    const batch = resetAllPageExperiments();
    if (batch.applied.length > 0) {
      setResetNotice(`已重置 ${batch.applied.length} 个本页实验`);
    }
  };

  const placeholder = experiments.length > 0
    ? '提问知识点，或直接下指令：如「把参数调到最大值看看变化」「重置实验」…'
    : '输入你想弄懂的问题，例如：右边的图想说明什么？';

  return (
    <div className={`${styles.panel} ${styles.pageQuestion}`}>
      <header className={styles.head}>
        <div className={styles.pqHeadCopy}>
          <div className={styles.pqMetaRow}>
            <span className={styles.pageMarker}>第 {pageNo} 页</span>
            <span className={styles.pqStatusPill} data-ready={Boolean(context && hasImage) || undefined} role="status">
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
            {experiments.length > 0 ? 'AI 助教 · 读图答疑 & 实时操控本页实验' : 'AI 助教 · 结合原稿与公式深度答疑'}
          </p>
        </div>
        <div className={styles.pqHeadActions}>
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
          <button type="button" className={styles.close} onClick={onClose} aria-label="关闭本页学习" title="关闭">×</button>
        </div>
      </header>

      {experiments.length > 0 && (
        <div className={styles.pqExpBar} aria-label="已接入的本页实验">
          <div className={styles.pqExpHead}>
            <span className={styles.pqExpLabel}>⚡ 已连接本页可操控实验（{experiments.length}）</span>
            <button type="button" className={styles.pqExpReset} onClick={handleQuickReset} disabled={busy}>
              ↺ 重置
            </button>
          </div>
          <div className={styles.pqExpChips}>
            {experiments.map((exp) => (
              <span key={exp.node_id} className={styles.pqExpChip} title={`${exp.title} · ${exp.params.length} 个可调参数`}>
                <span aria-hidden="true">{exp.kind === 'workshop_plugin' ? '🎛' : '✦'}</span>
                <span>{exp.title}</span>
                {exp.params.length > 0 && <em>{exp.params.length} 参</em>}
              </span>
            ))}
          </div>
          {resetNotice && <p className={styles.pqExpNotice} role="status">{resetNotice}</p>}
        </div>
      )}

      <div className={styles.body}>
        {prepareError && (
          <div className={styles.pqNoticeCard}>
            <p className={styles.error} role="alert">{prepareError}</p>
            <button type="button" className={styles.ghost} onClick={retry}>重新读取</button>
          </div>
        )}
        {context && !hasImage && (
          <div className={styles.pqNoticeCard}>
            <p className={styles.hint}>课件底图尚未生成，请稍后重新读取。</p>
            <button type="button" className={styles.ghost} onClick={retry}>重新读取</button>
          </div>
        )}
        {context && hasImage && context.pages.some((page) => !page.has_image) && (
          <p className={styles.hint}>
            第 {context.pages.filter((page) => !page.has_image).map((page) => page.page_no).join('、')} 页暂无底图，将结合该页文字作答。
          </p>
        )}

        {hasImage && !turns.length && !busy && (
          <section className={styles.questionStarter}>
            <div className={styles.pqStarterHead}>
              <h3>从这页开始</h3>
              <p>
                {experiments.length > 0
                  ? '你可以直接提问原理，也可以一句话指挥 AI 调节左侧实验参数或切换预设。'
                  : '点选下方快捷问题，或在底部输入你想弄懂的知识点。'}
              </p>
            </div>
            <div className={styles.pqPromptList}>
              {starterPrompts.map((prompt) => (
                <button
                  type="button"
                  key={prompt.text}
                  className={prompt.kind === 'control' ? styles.pqPromptControl : styles.pqPromptLearn}
                  onClick={() => void sendQuestion(prompt.text)}
                >
                  <span className={styles.pqPromptIcon} aria-hidden="true">
                    {prompt.kind === 'control' ? '⚡' : '✦'}
                  </span>
                  <span className={styles.pqPromptText}>{prompt.text}</span>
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
              <section className={styles.pqAiCard}>
                <header className={styles.pqAiHead}>
                  <span className={styles.pqAiBadge}>✦ 万象 AI 助教</span>
                  {turn.pages.length > 0 && (
                    <span className={styles.pqPageCite}>
                      依据 {turn.pages.map((p) => `第 ${p} 页`).join(' · ')}
                    </span>
                  )}
                </header>
                <div className={styles.qaAnswer}>
                  <Markdown remarkPlugins={[remarkMath]} rehypePlugins={[rehypeKatex]} skipHtml disallowedElements={['img']}>
                    {normalizeMathMarkdown(turn.answer)}
                  </Markdown>
                </div>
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
                          {turn.reverted ? '已还原' : '撤销调整'}
                        </button>
                      )}
                    </div>
                    <ul className={styles.pqActionList}>
                      {turn.appliedActions.map((act, idx) => (
                        <li key={`${act.node_id}-${idx}`}>
                          <strong>{act.title}</strong>：{act.description}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </section>
            </article>
          ))}

          {busy && (
            <div className={styles.pqThinking} role="status">
              <span className={styles.pqPulse} aria-hidden="true" />
              <span>{experiments.length > 0 ? 'AI 助教正在分析页面与实验参数…' : 'AI 助教正在结合原稿思考…'}</span>
            </div>
          )}
          <div ref={latest} />
        </div>
      </div>

      <form className={styles.qaForm} onSubmit={submit}>
        {error && <p className={styles.error} role="alert">{error}</p>}
        <div className={styles.pqComposer}>
          <textarea
            ref={input}
            rows={2}
            maxLength={2000}
            value={question}
            disabled={busy}
            aria-label="你的问题或实验操控指令"
            onKeyDown={handleKeyDown}
            onChange={(event) => setQuestion(event.target.value)}
            placeholder={placeholder}
          />
          <button
            type="submit"
            className={styles.pqSendBtn}
            title="Enter 发送 · Shift+Enter 换行"
            disabled={!hasImage || !question.trim() || busy}
          >
            {busy ? '…' : '发送 ↗'}
          </button>
        </div>
      </form>
    </div>
  );
}
