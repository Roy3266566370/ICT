import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PageLab, PageLabPreset } from '@/api/pptAI';
import {
  advancePlayback,
  nextStop,
  playbackStep,
  publicParams,
  labDefaults,
  playbackInput,
} from '@/ppt-ai/runtime/pageLabPlayback';
import {
  formatParamValue,
  notifyPageExperimentsChanged,
  registerPageExperiment,
  type ActionParamDiff,
  type ControllerApplyResult,
  type PageExperimentAction,
  type RejectedExperimentAction,
} from '@/components/ppt-ai/learning/pageExperimentBridge';
import { LabCanvas } from './LabCanvas';
import styles from './PageLabStageModal.module.css';

type Values = Record<string, number>;
export { labDefaults };

export interface PageLabExternalCommand {
  type: 'play' | 'pause' | 'seek';
  t?: number;
  nonce: number;
}

function clampNum(value: number, min?: number, max?: number): number {
  let v = value;
  if (typeof min === 'number' && Number.isFinite(min)) v = Math.max(min, v);
  if (typeof max === 'number' && Number.isFinite(max)) v = Math.min(max, v);
  return v;
}

export function PageLabPlayer({
  lab,
  identity,
  values,
  onValues,
  editable = true,
  standalone = false,
  externalTime,
  externalCommand,
  onTimeChange,
  onPlayingChange,
  aiPulse = false,
  focusTarget = null,
}: {
  lab: PageLab;
  identity: string;
  values: Values;
  onValues: (values: Values) => void;
  editable?: boolean;
  standalone?: boolean;
  externalTime?: { t: number; nonce: number };
  externalCommand?: PageLabExternalCommand;
  onTimeChange?: (t: number) => void;
  onPlayingChange?: (playing: boolean) => void;
  aiPulse?: boolean;
  focusTarget?: string | null;
}) {
  const [playback, setPlayback] = useState({ t: externalTime?.t ?? 0, playing: false });
  const [hoveredStopIdx, setHoveredStopIdx] = useState<number | null>(null);
  const [activePresetId, setActivePresetId] = useState<string | null>(null);
  const [compareA, setCompareA] = useState<Values | null>(null);
  const [viewingSlot, setViewingSlot] = useState<'A' | 'B'>('B');
  const compareBRef = useRef<Values | null>(null);
  const userInteractedRef = useRef(false);
  const presetTweenRef = useRef<number | null>(null);
  const timeline = lab.timeline;

  const cancelPresetTween = useCallback(() => {
    if (presetTweenRef.current !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(presetTweenRef.current);
      presetTweenRef.current = null;
    }
  }, []);

  // 进入实验时自动以缓动曲线顺滑播放约 2 秒并停在终态（用户操作即立即让出控制权）
  useEffect(() => {
    if (!timeline || externalTime !== undefined) return;
    userInteractedRef.current = false;
    const durationMs = 2000;
    const startedAt = performance.now();
    let rafId = 0;
    const tick = (now: number) => {
      if (userInteractedRef.current) return;
      const raw = Math.min(1, (now - startedAt) / durationMs);
      const eased = 1 - Math.pow(1 - raw, 3);
      const nextT = Number(eased.toFixed(4));
      setPlayback({ t: nextT, playing: raw < 1 });
      onTimeChange?.(nextT);
      if (raw < 1) {
        rafId = window.requestAnimationFrame(tick);
      } else {
        onPlayingChange?.(false);
      }
    };
    rafId = window.requestAnimationFrame(tick);
    return () => {
      window.cancelAnimationFrame(rafId);
    };
    // 仅在实验内容切换时执行一次进入演示
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lab.content_hash, Boolean(timeline)]);

  useEffect(() => () => cancelPresetTween(), [cancelPresetTween]);

  const seek = (t: number) => {
    userInteractedRef.current = true;
    const clamped = Math.max(0, Math.min(1, t));
    setPlayback({ t: clamped, playing: false });
    onTimeChange?.(clamped);
    onPlayingChange?.(false);
  };

  useEffect(() => {
    if (!externalTime) return;
    userInteractedRef.current = true;
    const clamped = Math.max(0, Math.min(1, externalTime.t));
    setPlayback({ t: clamped, playing: false });
    onPlayingChange?.(false);
  }, [externalTime?.nonce, externalTime?.t, onPlayingChange]);

  useEffect(() => {
    if (!externalCommand) return;
    userInteractedRef.current = true;
    if (externalCommand.type === 'play') {
      setPlayback((cur) => ({ t: cur.t >= 1 ? 0 : cur.t, playing: true }));
      onPlayingChange?.(true);
    } else if (externalCommand.type === 'pause') {
      setPlayback((cur) => ({ ...cur, playing: false }));
      onPlayingChange?.(false);
    } else if (externalCommand.type === 'seek' && typeof externalCommand.t === 'number') {
      const clamped = Math.max(0, Math.min(1, externalCommand.t));
      setPlayback({ t: clamped, playing: false });
      onTimeChange?.(clamped);
      onPlayingChange?.(false);
    }
  }, [externalCommand?.nonce, externalCommand?.type, externalCommand?.t, onPlayingChange, onTimeChange]);

  useEffect(() => {
    if (!playback.playing || !timeline || !userInteractedRef.current) return;
    let previous = performance.now();
    const timer = window.setInterval(() => {
      const now = performance.now();
      const elapsed = now - previous;
      previous = now;
      setPlayback((current) => {
        const next = advancePlayback(timeline, current.t, elapsed);
        onTimeChange?.(next.t);
        if (!next.playing && current.playing) {
          onPlayingChange?.(false);
        }
        return next;
      });
    }, 60);
    return () => window.clearInterval(timer);
  }, [playback.playing, timeline, onTimeChange, onPlayingChange]);

  const animateToValues = useCallback(
    (target: Values) => {
      cancelPresetTween();
      const start = { ...values };
      const keys = Object.keys(target).filter(
        (k) => typeof start[k] === 'number' && typeof target[k] === 'number' && Math.abs(target[k]! - start[k]!) > 1e-6,
      );
      if (!keys.length || typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
        onValues({ ...values, ...target });
        return;
      }
      const durationMs = 280;
      const startedAt = performance.now();
      const stepFrame = (now: number) => {
        const p = Math.min(1, (now - startedAt) / durationMs);
        const eased = 1 - Math.pow(1 - p, 3);
        const frame: Values = { ...values, ...target };
        for (const k of keys) {
          frame[k] = Number((start[k]! + (target[k]! - start[k]!) * eased).toFixed(4));
        }
        onValues(frame);
        if (p < 1) {
          presetTweenRef.current = window.requestAnimationFrame(stepFrame);
        } else {
          presetTweenRef.current = null;
          onValues({ ...values, ...target });
        }
      };
      presetTweenRef.current = window.requestAnimationFrame(stepFrame);
    },
    [cancelPresetTween, onValues, values],
  );

  const handleApplyPreset = (preset: PageLabPreset) => {
    userInteractedRef.current = true;
    setActivePresetId(preset.id);
    if (timeline && playback.t < 0.99) {
      seek(1);
    }
    animateToValues(preset.params);
  };

  const handlePinCompareA = () => {
    if (!compareA) {
      setCompareA({ ...values });
      compareBRef.current = { ...values };
      setViewingSlot('B');
    } else {
      setCompareA(null);
      compareBRef.current = null;
      setViewingSlot('B');
    }
  };

  const handleSwitchCompareSlot = (slot: 'A' | 'B') => {
    if (!compareA) return;
    if (slot === 'A' && viewingSlot === 'B') {
      compareBRef.current = { ...values };
      setViewingSlot('A');
      animateToValues(compareA);
    } else if (slot === 'B' && viewingSlot === 'A' && compareBRef.current) {
      setViewingSlot('B');
      animateToValues(compareBRef.current);
    }
  };

  const input = useMemo(() => playbackInput(values, timeline, playback.t), [values, timeline, playback.t]);
  const toggle = () => {
    userInteractedRef.current = true;
    setPlayback((current) => {
      const nextPlaying = !current.playing;
      onPlayingChange?.(nextPlaying);
      return { t: current.t >= 1 ? 0 : current.t, playing: nextPlaying };
    });
  };

  const normalizedFocus = (focusTarget || '').trim().toLowerCase();
  const visibleParams = useMemo(() => publicParams(lab), [lab]);
  const currentStepIdx = timeline ? playbackStep(timeline, playback.t) : 0;
  const currentStop = timeline?.stops[currentStepIdx];
  const presets = lab.presets || [];

  return (
    <div
      className={styles.player}
      data-standalone={standalone || undefined}
      data-ai-pulse={aiPulse || undefined}
      tabIndex={0}
      aria-label="交互演示播放器"
      onPointerDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.code === 'Space' && event.target === event.currentTarget && timeline) {
          event.preventDefault();
          toggle();
        }
      }}
    >
      <div className={styles.canvasShell}>
        <LabCanvas
          key={`${identity}-${lab.content_hash}`}
          lab={lab}
          values={input}
          identity={identity}
          editable={editable}
          fitDialog={standalone}
          onParamChange={
            editable
              ? (patch) => {
                  userInteractedRef.current = true;
                  setActivePresetId(null);
                  if (viewingSlot === 'B' && compareA) {
                    compareBRef.current = { ...values, ...patch };
                  }
                  onValues({ ...values, ...patch });
                }
              : undefined
          }
        />
        {lab.data_origin === 'sample' && (
          <span className={styles.originPill} title="实验当前使用教学示例数值，可与原稿对照核对">
            示例数据
          </span>
        )}
      </div>

      {/* 时间轴控件：进度条上的刻度检查点 + 单行当前阶段 */}
      {timeline && (
        <div className={styles.timelineCard}>
          <div className={styles.timelineTop}>
            <div className={styles.timelineButtons}>
              <button type="button" className={styles.playBtn} onClick={toggle}>
                {playback.playing ? '❚❚ 暂停' : '▶ 播放'}
              </button>
              <button
                type="button"
                className={styles.stepBtn}
                disabled={playback.t >= 1}
                onClick={() => seek(nextStop(timeline, playback.t))}
              >
                下一阶段
              </button>
            </div>
            <div className={styles.stageSingleLine} title={currentStop?.label || ''}>
              <span className={styles.stageIndex}>
                阶段 {currentStepIdx + 1}/{timeline.stops.length}
              </span>
              <span className={styles.stageName}>{currentStop?.label || '演示中'}</span>
            </div>
            <output className={styles.percentReadout}>{Math.round(playback.t * 100)}%</output>
          </div>

          <div className={styles.scrubberWrap}>
            <div className={styles.scrubberTrack}>
              <div className={styles.scrubberFill} style={{ width: `${(playback.t * 100).toFixed(2)}%` }} />
            </div>
            <input
              className={styles.scrubberInput}
              aria-label="演示进度"
              type="range"
              min={0}
              max={1}
              step={0.001}
              value={playback.t}
              onChange={(event) => seek(Number(event.target.value))}
            />
            <div className={styles.stopTicks} aria-label="阶段检查点">
              {timeline.stops.map((stop, idx) => {
                const reached = playback.t >= stop.t - 1e-4;
                const active = currentStepIdx === idx;
                return (
                  <button
                    key={idx}
                    type="button"
                    className={styles.stopTick}
                    style={{ left: `${(stop.t * 100).toFixed(2)}%` }}
                    data-reached={reached || undefined}
                    data-active={active || undefined}
                    aria-label={`跳至阶段 ${idx + 1}：${stop.label}`}
                    onMouseEnter={() => setHoveredStopIdx(idx)}
                    onMouseLeave={() => setHoveredStopIdx((cur) => (cur === idx ? null : cur))}
                    onFocus={() => setHoveredStopIdx(idx)}
                    onBlur={() => setHoveredStopIdx((cur) => (cur === idx ? null : cur))}
                    onClick={() => seek(stop.t)}
                  >
                    {hoveredStopIdx === idx && <span className={styles.stopTooltip}>{stop.label}</span>}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* 参数卡片：自定义主色滑杆 + 等宽数字 + 预设切换 + A/B 对比 */}
      {(visibleParams.length > 0 || presets.length > 0) && (
        <div className={styles.paramsCard}>
          <div className={styles.paramsCardHead}>
            <div className={styles.presetRow}>
              {presets.length > 0 ? (
                presets.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    className={styles.presetChip}
                    data-active={activePresetId === preset.id || undefined}
                    disabled={!editable}
                    onClick={() => handleApplyPreset(preset)}
                  >
                    {preset.label}
                  </button>
                ))
              ) : (
                <span className={styles.paramsCardTitle}>参数调节</span>
              )}
            </div>
            <div className={styles.paramsCardTools}>
              {editable && visibleParams.length > 0 && (
                <button
                  type="button"
                  className={styles.toolGhostBtn}
                  data-active={Boolean(compareA) || undefined}
                  onClick={handlePinCompareA}
                  title="定格当前参数为 A 组，以便调节 B 组进行对比切换"
                >
                  {compareA ? '退出对比' : 'A/B 对比'}
                </button>
              )}
              <button
                type="button"
                className={styles.toolGhostBtn}
                onClick={() => {
                  userInteractedRef.current = true;
                  setActivePresetId(null);
                  setCompareA(null);
                  seek(1);
                  if (editable) onValues(labDefaults(lab));
                }}
              >
                ↺ 重置
              </button>
            </div>
          </div>

          {compareA && (
            <div className={styles.compareStrip} role="group" aria-label="A/B 参数对比">
              <button
                type="button"
                className={styles.compareSlotBtn}
                data-active={viewingSlot === 'A' || undefined}
                onClick={() => handleSwitchCompareSlot('A')}
              >
                方案 A（基准）
              </button>
              <button
                type="button"
                className={styles.compareSlotBtn}
                data-active={viewingSlot === 'B' || undefined}
                onClick={() => handleSwitchCompareSlot('B')}
              >
                方案 B（当前）
              </button>
              <span className={styles.compareDiffSummary}>
                {visibleParams
                  .slice(0, 3)
                  .map((p) => {
                    const aVal = compareA[p.id] ?? p.default;
                    const bVal = (viewingSlot === 'B' ? values[p.id] : compareBRef.current?.[p.id]) ?? p.default;
                    return `${p.label}: ${Number(aVal.toFixed(2))} vs ${Number(bVal.toFixed(2))}`;
                  })
                  .join(' · ')}
              </span>
            </div>
          )}

          <fieldset className={styles.sliders} disabled={!editable}>
            {visibleParams.map((param) => {
              const curVal = values[param.id] ?? param.default;
              const pct = Math.max(0, Math.min(100, ((curVal - param.min) / Math.max(1e-9, param.max - param.min)) * 100));
              const focused =
                Boolean(normalizedFocus) &&
                (param.id.toLowerCase() === normalizedFocus ||
                  param.label.toLowerCase().includes(normalizedFocus) ||
                  normalizedFocus.includes(param.id.toLowerCase()));
              return (
                <label key={param.id} className={styles.slider} data-ai-focused={focused || undefined}>
                  <span className={styles.sliderLabel}>{param.label}</span>
                  <output className={styles.sliderValue}>
                    {Number(curVal.toFixed(4))}
                    {param.unit}
                  </output>
                  <input
                    className={styles.customRange}
                    style={{ ['--range-pct' as string]: `${pct.toFixed(1)}%` }}
                    type="range"
                    aria-label={param.label}
                    min={param.min}
                    max={param.max}
                    step={param.step}
                    value={curVal}
                    onChange={(event) => {
                      userInteractedRef.current = true;
                      setActivePresetId(null);
                      const nextVals = { ...values, [param.id]: Number(event.target.value) };
                      if (viewingSlot === 'B' && compareA) {
                        compareBRef.current = nextVals;
                      }
                      onValues(nextVals);
                    }}
                  />
                  <span className={styles.sliderTicks} aria-hidden="true">
                    <span>{param.min}</span>
                    <span>{param.max}</span>
                  </span>
                </label>
              );
            })}
          </fieldset>
        </div>
      )}
    </div>
  );
}

/**
 * 为挂载的 SlideDemoNode 与活页剧场 StagePlayer 共享的实验桥接控制器 Hook：
 * 支持全量动作协议、平滑参数动画、before→after 差异、失败原因与脉冲高亮。
 */
export function usePageLabExperimentBridge({
  lab,
  nodeId,
  editable,
  values,
  setValues,
}: {
  lab: PageLab;
  nodeId: string;
  editable: boolean;
  values: Values;
  setValues: (next: Values) => void;
}) {
  const [externalCommand, setExternalCommand] = useState<PageLabExternalCommand | undefined>(undefined);
  const [aiPulse, setAiPulse] = useState(false);
  const [focusTarget, setFocusTarget] = useState<string | null>(null);

  const valuesRef = useRef(values);
  valuesRef.current = values;
  const timeRef = useRef(0);
  const playingRef = useRef(false);
  const tweenFrameRef = useRef<number | null>(null);
  const pulseTimerRef = useRef<number | null>(null);

  const cancelTween = useCallback(() => {
    if (tweenFrameRef.current !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(tweenFrameRef.current);
      tweenFrameRef.current = null;
    }
  }, []);

  const animateValuesTo = useCallback(
    (target: Values) => {
      cancelTween();
      const start = { ...valuesRef.current };
      valuesRef.current = { ...target };
      if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
        setValues({ ...target });
        return;
      }
      const changedKeys = Object.keys(target).filter((key) => {
        const sVal = start[key];
        const tVal = target[key];
        return typeof sVal === 'number' && typeof tVal === 'number' && Math.abs(tVal - sVal) > 1e-6;
      });
      if (changedKeys.length === 0) {
        setValues({ ...target });
        return;
      }
      const durationMs = 240;
      const startedAt = performance.now();
      const stepFrame = (now: number) => {
        const progress = Math.min(1, (now - startedAt) / durationMs);
        const eased = 1 - Math.pow(1 - progress, 3);
        const frameVals: Values = { ...target };
        for (const key of changedKeys) {
          const sVal = start[key];
          const tVal = target[key];
          if (typeof sVal === 'number' && typeof tVal === 'number') {
            frameVals[key] = Number((sVal + (tVal - sVal) * eased).toFixed(5));
          }
        }
        setValues(frameVals);
        if (progress < 1) {
          tweenFrameRef.current = window.requestAnimationFrame(stepFrame);
        } else {
          tweenFrameRef.current = null;
          setValues({ ...target });
        }
      };
      tweenFrameRef.current = window.requestAnimationFrame(stepFrame);
    },
    [cancelTween, setValues],
  );

  const triggerPulse = useCallback((target?: string) => {
    if (pulseTimerRef.current !== null) {
      window.clearTimeout(pulseTimerRef.current);
    }
    setAiPulse(true);
    setFocusTarget(target || null);
    pulseTimerRef.current = window.setTimeout(() => {
      setAiPulse(false);
      setFocusTarget(null);
      pulseTimerRef.current = null;
    }, 1500);
  }, []);

  useEffect(() => {
    return () => {
      cancelTween();
      if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current);
    };
  }, [cancelTween]);

  const handleTimeChange = useCallback((t: number) => {
    timeRef.current = t;
  }, []);

  const handlePlayingChange = useCallback((playing: boolean) => {
    playingRef.current = playing;
    notifyPageExperimentsChanged();
  }, []);

  const handleUserValues = useCallback(
    (next: Values) => {
      cancelTween();
      valuesRef.current = next;
      setValues(next);
      notifyPageExperimentsChanged();
    },
    [cancelTween, setValues],
  );

  useEffect(() => {
    if (!editable) return;
    const exposed = publicParams(lab);
    const title = lab.title || 'AI 交互实验';
    const availableParams = exposed.map((p) => (p.label && p.label !== p.id ? `${p.label} (${p.id})` : p.id));
    const labPresets = lab.presets || [];

    return registerPageExperiment({
      nodeId,
      getState: () => ({
        node_id: nodeId,
        kind: 'demo',
        title,
        params: exposed.map((p) => ({
          key: p.id,
          label: p.label,
          value: valuesRef.current[p.id] ?? p.default,
          min: p.min,
          max: p.max,
          step: p.step,
          unit: p.unit,
        })),
        presets: labPresets.map((pr) => ({ id: pr.id, label: pr.label })),
        has_timeline: Boolean(lab.timeline),
        timeline_t: lab.timeline ? Number(timeRef.current.toFixed(3)) : undefined,
        playing: lab.timeline ? playingRef.current : undefined,
        focus_targets: exposed.map((p) => p.id),
      }),
      takeSnapshot: () => ({ values: { ...valuesRef.current }, t: timeRef.current, playing: playingRef.current }),
      restoreSnapshot: (snap) => {
        const saved = snap as { values: Values; t: number; playing?: boolean } | undefined;
        if (!saved) return;
        cancelTween();
        valuesRef.current = { ...saved.values };
        setValues({ ...saved.values });
        if (lab.timeline) {
          timeRef.current = saved.t;
          playingRef.current = Boolean(saved.playing);
          setExternalCommand((prev) => ({
            type: saved.playing ? 'play' : 'seek',
            t: saved.t,
            nonce: (prev?.nonce ?? 0) + 1,
          }));
        }
      },
      pulseHighlight: triggerPulse,
      applyAction: (action: PageExperimentAction): ControllerApplyResult => {
        if (action.type === 'reset') {
          const defaults = labDefaults(lab);
          const diffs: ActionParamDiff[] = exposed
            .filter((p) => Math.abs((valuesRef.current[p.id] ?? p.default) - (defaults[p.id] ?? p.default)) > 1e-6)
            .map((p) => ({
              key: p.id,
              label: p.label,
              before: Number((valuesRef.current[p.id] ?? p.default).toFixed(4)),
              after: Number((defaults[p.id] ?? p.default).toFixed(4)),
              unit: p.unit,
            }));
          animateValuesTo(defaults);
          if (lab.timeline) {
            timeRef.current = 1;
            playingRef.current = false;
            setExternalCommand((prev) => ({ type: 'seek', t: 1, nonce: (prev?.nonce ?? 0) + 1 }));
          }
          return {
            node_id: nodeId,
            title,
            type: 'reset',
            description: '已重置参数与时间轴',
            diffs: diffs.length ? diffs : undefined,
          };
        }

        if (action.type === 'apply_preset') {
          const preset = action.preset_id ? labPresets.find((pr) => pr.id === action.preset_id) : undefined;
          if (!preset) {
            const avail = labPresets.map((pr) => pr.label);
            return {
              applied: null,
              rejected: [
                {
                  node_id: nodeId,
                  type: 'apply_preset',
                  reason: avail.length ? `未找到预设「${action.preset_id || ''}」，可用的有：${avail.join('、')}` : '当前实验暂无预设',
                  available: avail,
                },
              ],
            };
          }
          const byId = new Map(exposed.map((p) => [p.id, p]));
          const next = { ...valuesRef.current };
          const diffs: ActionParamDiff[] = [];
          for (const [k, raw] of Object.entries(preset.params)) {
            const spec = byId.get(k);
            if (!spec || typeof raw !== 'number' || !Number.isFinite(raw)) continue;
            const beforeVal = valuesRef.current[k] ?? spec.default;
            const clamped = clampNum(raw, spec.min, spec.max);
            next[k] = clamped;
            diffs.push({
              key: k,
              label: spec.label,
              before: Number(beforeVal.toFixed(4)),
              after: Number(clamped.toFixed(4)),
              unit: spec.unit,
            });
          }
          animateValuesTo(next);
          return {
            node_id: nodeId,
            title,
            type: 'apply_preset',
            description: `已切换预设「${preset.label}」`,
            diffs: diffs.length ? diffs : undefined,
          };
        }

        if (action.type === 'play' || action.type === 'pause') {
          if (!lab.timeline) {
            return {
              applied: null,
              rejected: [{ node_id: nodeId, type: action.type, reason: `实验「${title}」没有可播放的时间轴` }],
            };
          }
          playingRef.current = action.type === 'play';
          setExternalCommand((prev) => ({ type: action.type === 'play' ? 'play' : 'pause', nonce: (prev?.nonce ?? 0) + 1 }));
          return {
            node_id: nodeId,
            title,
            type: action.type,
            description: action.type === 'play' ? '开始播放动画' : '已暂停动画',
          };
        }

        if (action.type === 'set_time') {
          if (!lab.timeline) {
            return {
              applied: null,
              rejected: [{ node_id: nodeId, type: 'set_time', reason: `实验「${title}」没有时间轴` }],
            };
          }
          if (typeof action.t !== 'number' || !Number.isFinite(action.t)) {
            return {
              applied: null,
              rejected: [{ node_id: nodeId, type: 'set_time', reason: '时间轴进度数值无效' }],
            };
          }
          const prevT = timeRef.current;
          const nextT = clampNum(action.t, 0, 1);
          timeRef.current = nextT;
          playingRef.current = false;
          setExternalCommand((prev) => ({ type: 'seek', t: nextT, nonce: (prev?.nonce ?? 0) + 1 }));
          return {
            node_id: nodeId,
            title,
            type: 'set_time',
            description: `时间轴 ${Math.round(prevT * 100)}% → ${Math.round(nextT * 100)}%`,
            diffs: [
              {
                key: 'timeline_t',
                label: '时间轴',
                before: Math.round(prevT * 100),
                after: Math.round(nextT * 100),
                unit: '%',
              },
            ],
          };
        }

        if (action.type === 'focus') {
          const target = (action.focus_target || '').trim();
          if (!target) {
            return {
              applied: null,
              rejected: [{ node_id: nodeId, type: 'focus', reason: '未指定高亮聚焦目标', available: availableParams }],
            };
          }
          triggerPulse(target);
          return {
            node_id: nodeId,
            title,
            type: 'focus',
            description: `已高亮聚焦「${target}」`,
            focusTarget: target,
          };
        }

        if (action.type === 'compare' && action.compare_variants && action.compare_variants.length >= 2) {
          const first = action.compare_variants[0];
          if (!first) return null;
          const byId = new Map(exposed.map((p) => [p.id, p]));
          const next = { ...valuesRef.current };
          const diffs: ActionParamDiff[] = [];
          for (const [k, raw] of Object.entries(first.params || {})) {
            const spec = byId.get(k);
            if (!spec || typeof raw !== 'number' || !Number.isFinite(raw)) continue;
            const beforeVal = valuesRef.current[k] ?? spec.default;
            const clamped = clampNum(raw, spec.min, spec.max);
            next[k] = clamped;
            diffs.push({
              key: k,
              label: spec.label,
              before: Number(beforeVal.toFixed(4)),
              after: Number(clamped.toFixed(4)),
              unit: spec.unit,
            });
          }
          animateValuesTo(next);
          return {
            node_id: nodeId,
            title,
            type: 'compare',
            description: `已载入对比组「${first.label}」，可随时切换 ${action.compare_variants.map((v) => v.label).join(' / ')}`,
            diffs: diffs.length ? diffs : undefined,
            compareVariants: action.compare_variants,
            activeVariantIndex: 0,
          };
        }

        if (action.type === 'set_params' || action.type === 'adjust_params') {
          const byId = new Map(exposed.map((p) => [p.id, p]));
          const next = { ...valuesRef.current };
          const diffs: ActionParamDiff[] = [];
          const missing: string[] = [];

          if (action.type === 'set_params' && action.params) {
            for (const [k, raw] of Object.entries(action.params)) {
              const spec = byId.get(k);
              if (!spec) {
                missing.push(k);
                continue;
              }
              if (typeof raw !== 'number' || !Number.isFinite(raw)) continue;
              const beforeVal = valuesRef.current[k] ?? spec.default;
              const clamped = clampNum(raw, spec.min, spec.max);
              next[k] = clamped;
              diffs.push({
                key: k,
                label: spec.label,
                before: Number(beforeVal.toFixed(4)),
                after: Number(clamped.toFixed(4)),
                unit: spec.unit,
              });
            }
          } else if (action.type === 'adjust_params') {
            for (const [k, delta] of Object.entries(action.deltas || {})) {
              const spec = byId.get(k);
              if (!spec) {
                missing.push(k);
                continue;
              }
              if (typeof delta !== 'number' || !Number.isFinite(delta)) continue;
              const beforeVal = valuesRef.current[k] ?? spec.default;
              const clamped = clampNum(beforeVal + delta, spec.min, spec.max);
              next[k] = clamped;
              diffs.push({
                key: k,
                label: spec.label,
                before: Number(beforeVal.toFixed(4)),
                after: Number(clamped.toFixed(4)),
                unit: spec.unit,
              });
            }
            for (const [k, scale] of Object.entries(action.scales || {})) {
              const spec = byId.get(k);
              if (!spec) {
                if (!missing.includes(k)) missing.push(k);
                continue;
              }
              if (typeof scale !== 'number' || !Number.isFinite(scale)) continue;
              const beforeVal = valuesRef.current[k] ?? spec.default;
              const base = next[k] ?? beforeVal;
              const clamped = clampNum(base * scale, spec.min, spec.max);
              next[k] = clamped;
              const existingIdx = diffs.findIndex((d) => d.key === k);
              const diffItem: ActionParamDiff = {
                key: k,
                label: spec.label,
                before: Number(beforeVal.toFixed(4)),
                after: Number(clamped.toFixed(4)),
                unit: spec.unit,
              };
              if (existingIdx >= 0) diffs[existingIdx] = diffItem;
              else diffs.push(diffItem);
            }
          }

          const rejectedList: RejectedExperimentAction[] = missing.length
            ? [
                {
                  node_id: nodeId,
                  type: action.type,
                  reason: `未找到参数 ${missing.join('、')}${availableParams.length ? `，可用的有：${availableParams.join('、')}` : ''}`,
                  available: availableParams,
                },
              ]
            : [];

          if (!diffs.length) {
            return {
              applied: null,
              rejected: rejectedList.length
                ? rejectedList
                : [{ node_id: nodeId, type: action.type, reason: '未匹配到可调节的有效参数', available: availableParams }],
            };
          }

          animateValuesTo(next);
          return {
            applied: {
              node_id: nodeId,
              title,
              type: 'set_params',
              description: diffs
                .map((d) => `${d.label} ${formatParamValue(d.before, d.unit)} → ${formatParamValue(d.after, d.unit)}`)
                .join('，'),
              diffs,
              focusTarget: diffs.length === 1 ? diffs[0]?.key : undefined,
            },
            rejected: rejectedList.length ? rejectedList : undefined,
          };
        }

        return null;
      },
    });
  }, [animateValuesTo, cancelTween, editable, lab, nodeId, setValues, triggerPulse]);

  return {
    externalCommand,
    aiPulse,
    focusTarget,
    handleTimeChange,
    handlePlayingChange,
    handleUserValues,
  };
}
