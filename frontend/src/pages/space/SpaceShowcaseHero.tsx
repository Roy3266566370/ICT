import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { parseAiRulePayload, type AiRulePreferredView } from '@/canvas/aiRuleBlock';
import type { CustomBlockRecord } from '@/canvas/customBlocks';
import { SpaceCover } from './SpaceCard';
import { relativeAssetTime, SPACE_KIND_LABEL, spaceItemHref, type SpaceItem } from './spaceItems';
import { IconArrowUpRight, IconPin, IconPlayback, IconPlus } from './SpaceIcons';
import styles from '../SpacePage.module.css';

const VIEW_LABELS: Record<AiRulePreferredView, string> = {
  auto: '自适应视图',
  shapes: '2D 图形',
  grid: '网格热图',
  chart: '曲线图',
  graph: '节点拓扑图',
  timeline: '甘特时间轴',
  table: '步骤数据表',
};

function PinnedBlockStage({ record }: { record: CustomBlockRecord }): JSX.Element {
  const aiPayload = useMemo(
    () => (record.kind === 'aiRule' ? parseAiRulePayload(record.payload) : null),
    [record],
  );

  if (record.kind === 'aiRule') {
    const viewLabel = VIEW_LABELS[aiPayload?.preferredView ?? 'auto'] ?? '自适应视图';
    const inputs = aiPayload?.inputs?.length
      ? aiPayload.inputs.slice(0, 3).map((p) => p.label)
      : ['参数 / 上游输入'];
    const outputs = aiPayload?.outputs?.length
      ? aiPayload.outputs.slice(0, 3).map((p) => p.label)
      : ['帧序列 / 数值输出'];
    const controls = (aiPayload?.controls ?? []).slice(0, 4);
    const summary = aiPayload?.summary || record.summary || '在定象坊画布中可自由连线、调参与逐帧运行。';

    return (
      <div className={styles.blockHeroStage}>
        <div className={styles.blockHeroTop}>
          <span className={styles.blockHeroBadge}>AI 规则积木 · {viewLabel}</span>
          <span className={styles.blockHeroMeta}>
            {aiPayload?.controls.length ?? 0} 个可调参数
            {aiPayload?.presets?.length ? ` · ${aiPayload.presets.length} 组预设` : ''}
          </span>
        </div>

        <div className={styles.blockHeroWireRow}>
          <div className={styles.blockPortCol}>
            {inputs.map((label) => (
              <span key={label} className={styles.blockPortChip}>
                <i className={styles.blockPortDotIn} aria-hidden="true" />
                {label}
              </span>
            ))}
          </div>

          <span className={styles.blockWireLine} aria-hidden="true" />

          <div className={styles.blockCoreCard}>
            <strong>{record.title}</strong>
            <p>{summary}</p>
          </div>

          <span className={styles.blockWireLine} aria-hidden="true" />

          <div className={`${styles.blockPortCol} ${styles.blockPortColRight}`}>
            {outputs.map((label) => (
              <span key={label} className={styles.blockPortChip}>
                {label}
                <i className={styles.blockPortDotOut} aria-hidden="true" />
              </span>
            ))}
          </div>
        </div>

        {controls.length > 0 ? (
          <div className={styles.blockHeroControls}>
            <span className={styles.blockHeroCtrlLabel}>可调控件</span>
            {controls.map((c) => (
              <span key={c.key} className={styles.blockHeroCtrlPill}>{c.label}</span>
            ))}
          </div>
        ) : null}
      </div>
    );
  }

  // 复合封装积木：基于真实内部节点与连线渲染迷你拓扑蓝图
  const innerNodes = record.sub.nodes.filter((n) => n.type !== 'portIn' && n.type !== 'portOut');
  const xs = innerNodes.map((n) => n.x);
  const ys = innerNodes.map((n) => n.y);
  const minX = xs.length ? Math.min(...xs) : 0;
  const maxX = xs.length ? Math.max(...xs) : 300;
  const minY = ys.length ? Math.min(...ys) : 0;
  const maxY = ys.length ? Math.max(...ys) : 120;
  const spanX = Math.max(180, maxX - minX);
  const spanY = Math.max(90, maxY - minY);
  const posById = new Map(
    innerNodes.map((n) => [
      n.id,
      {
        x: 52 + ((n.x - minX) / spanX) * 296,
        y: 28 + ((n.y - minY) / spanY) * 76,
      },
    ]),
  );
  const inCount = record.sub.ports.filter((p) => p.dir === 'in').length;
  const outCount = record.sub.ports.filter((p) => p.dir === 'out').length;

  return (
    <div className={styles.blockHeroStage}>
      <div className={styles.blockHeroTop}>
        <span className={styles.blockHeroBadge}>复合封装积木</span>
        <span className={styles.blockHeroMeta}>
          {innerNodes.length} 个内部积木 · {record.sub.wires.length} 条连线 · {inCount} 入 / {outCount} 出
        </span>
      </div>

      <svg className={styles.blockTopoSvg} viewBox="0 0 400 132" role="img" aria-label={`${record.title} 内部拓扑预览`}>
        {record.sub.wires.map((w) => {
          const from = posById.get(w.from);
          const to = posById.get(w.to);
          if (!from || !to) return null;
          const midX = (from.x + to.x) / 2;
          return (
            <path
              key={w.id}
              d={`M ${from.x + 28} ${from.y} C ${midX} ${from.y}, ${midX} ${to.y}, ${to.x - 28} ${to.y}`}
              fill="none"
              stroke="rgba(28, 46, 203, 0.45)"
              strokeWidth="2"
            />
          );
        })}
        {innerNodes.slice(0, 12).map((n) => {
          const pt = posById.get(n.id);
          if (!pt) return null;
          const label = (n.text?.trim().split('\n')[0] || n.type).slice(0, 7);
          return (
            <g key={n.id} transform={`translate(${pt.x - 32}, ${pt.y - 13})`}>
              <rect width="64" height="26" rx="6" fill="#fffdf8" stroke="rgba(17, 19, 18, 0.2)" />
              <rect width="64" height="5" rx="2" fill="#116f68" opacity="0.85" />
              <text x="32" y="18" textAnchor="middle" fontSize="8.5" fill="#17231f">{label}</text>
            </g>
          );
        })}
      </svg>

      {record.summary ? (
        <p className={styles.blockHeroFootNote}>{record.summary}</p>
      ) : null}
    </div>
  );
}

interface Props {
  heroItem: SpaceItem | null;
  totalItems: number;
  now: number;
  reducedMotion: boolean;
  onManagePins: () => void;
  onCreateDeck: () => void;
  onCreateCanvas: () => void;
}

function itemSubtitle(item: SpaceItem, now: number): string {
  const rel = relativeAssetTime(item.time, now);
  if (item.kind === 'material') {
    return [`通文册 · ${item.record.page_count} 页动态幻灯片`, rel].filter(Boolean).join(' · ');
  }
  if (item.kind === 'work') {
    return [`定象坊 · ${item.record.node_count} 个交互积木`, rel].filter(Boolean).join(' · ');
  }
  return ['本机积木', rel ? `创建于 ${rel}` : ''].filter(Boolean).join(' · ');
}

function LiveFourierMini({ reducedMotion }: { reducedMotion: boolean }): JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [harmonics, setHarmonics] = useState(5);
  const [playing, setPlaying] = useState(!reducedMotion);
  const phaseRef = useRef(0);

  useEffect(() => {
    if (reducedMotion) setPlaying(false);
  }, [reducedMotion]);

  useEffect(() => {
    let raf = 0;
    const draw = () => {
      const canvas = canvasRef.current;
      if (canvas) {
        const rect = canvas.getBoundingClientRect();
        if (rect.width > 0) {
          const dpr = Math.min(window.devicePixelRatio || 1, 2);
          const w = Math.round(rect.width * dpr);
          const h = Math.round(rect.height * dpr);
          if (canvas.width !== w || canvas.height !== h) {
            canvas.width = w;
            canvas.height = h;
          }
          const ctx = canvas.getContext('2d');
          if (ctx) {
            ctx.clearRect(0, 0, w, h);
            ctx.strokeStyle = 'rgba(255,255,255,0.09)';
            ctx.lineWidth = dpr;
            ctx.beginPath();
            ctx.moveTo(0, h / 2);
            ctx.lineTo(w, h / 2);
            ctx.stroke();

            ctx.strokeStyle = 'rgba(131, 232, 234, 0.24)';
            ctx.setLineDash([5 * dpr, 5 * dpr]);
            ctx.beginPath();
            for (let px = 0; px <= w; px += 4) {
              const theta = (px / w) * Math.PI * 4 + phaseRef.current;
              const py = h / 2 - (Math.sin(theta) >= 0 ? 1 : -1) * h * 0.3;
              if (px === 0) ctx.moveTo(px, py);
              else ctx.lineTo(px, py);
            }
            ctx.stroke();
            ctx.setLineDash([]);

            ctx.strokeStyle = '#f3b75c';
            ctx.lineWidth = 2.4 * dpr;
            ctx.beginPath();
            for (let px = 0; px <= w; px += 2) {
              const theta = (px / w) * Math.PI * 4 + phaseRef.current;
              let sum = 0;
              for (let n = 1; n <= harmonics; n += 2) {
                sum += (4 / (Math.PI * n)) * Math.sin(n * theta);
              }
              const py = h / 2 - sum * h * 0.3;
              if (px === 0) ctx.moveTo(px, py);
              else ctx.lineTo(px, py);
            }
            ctx.stroke();
          }
        }
      }
      if (playing && !reducedMotion) {
        phaseRef.current += 0.024;
        raf = window.requestAnimationFrame(draw);
      }
    };
    draw();
    return () => window.cancelAnimationFrame(raf);
  }, [harmonics, playing, reducedMotion]);

  return (
    <div className={styles.liveStage}>
      <div className={styles.liveStageTop}>
        <span className={styles.livePill}><i aria-hidden="true" />LIVE · 万象交互展台</span>
        <span className={styles.liveFormula}>f(x) = Σ (4/πn)·sin(nx)</span>
      </div>
      <canvas ref={canvasRef} className={styles.fourierCanvas} aria-label="傅里叶级数方波合成实时演示" />
      <div className={styles.liveControls}>
        <label>
          <span>谐波阶数 N</span>
          <input
            type="range"
            min={1}
            max={15}
            step={2}
            value={harmonics}
            onChange={(e) => setHarmonics(Number(e.target.value))}
          />
          <strong>{harmonics}</strong>
        </label>
        <button
          type="button"
          className={styles.liveToggleBtn}
          onClick={() => setPlaying((v) => !v)}
        >
          <IconPlayback playing={playing} /> {playing ? '暂停波形' : '播放波形'}
        </button>
      </div>
    </div>
  );
}

export function SpaceShowcaseHero({
  heroItem,
  totalItems,
  now,
  reducedMotion,
  onManagePins,
  onCreateDeck,
  onCreateCanvas,
}: Props): JSX.Element {
  if (!heroItem) {
    return (
      <section className={`${styles.card} ${styles.bentoHeroPin}`} aria-label="置顶代表作展柜">
        <div className={styles.cardPad}>
          <div className={styles.cardHead}>
            <div>
              <p className={styles.kicker}>★ FEATURED SHOWCASE · 主页展柜</p>
              <h2 className={styles.cardTitle}>把最得意的交互作品挂在主页</h2>
            </div>
          </div>
          <LiveFourierMini reducedMotion={reducedMotion} />
          <div className={styles.stageCaption}>
            <div>
              <strong>还没有创作内容</strong>
              <p>新建一份原生演示文稿，或在定象坊拼装一个可调参沙盘，这里将自动成为你的代表作展位。</p>
            </div>
            <div className={styles.inlineRow}>
              <button type="button" className={`${styles.btn} ${styles.btnSm} ${styles.btnPrimary}`} onClick={onCreateDeck}>
                <IconPlus /> 新建课件
              </button>
              <button type="button" className={`${styles.btn} ${styles.btnSm} ${styles.btnGhost}`} onClick={onCreateCanvas}>
                <IconPlus /> 新建沙盘画布
              </button>
            </div>
          </div>
        </div>
      </section>
    );
  }

  const openLabel = heroItem.kind === 'material' ? '打开通文册' : heroItem.kind === 'work' ? '打开沙盘' : '去画布使用';

  return (
    <section className={`${styles.card} ${styles.bentoHeroPin}`} aria-label="置顶代表作">
      <div className={styles.cardPad}>
        <div className={styles.cardHead}>
          <div style={{ minWidth: 0 }}>
            <p className={styles.kicker}>★ FEATURED SHOWCASE · 置顶代表作</p>
            <h2 className={styles.cardTitle} title={heroItem.title}>{heroItem.title}</h2>
          </div>
          {totalItems > 1 ? (
            <div className={styles.inlineRow}>
              <button type="button" className={`${styles.btn} ${styles.btnSm} ${styles.btnGhost}`} onClick={onManagePins}>
                <IconPin /> 管理置顶
              </button>
            </div>
          ) : null}
        </div>

        <Link className={styles.heroStageLink} to={spaceItemHref(heroItem)}>
          <div className={styles.heroStageFrame}>
            {heroItem.kind === 'block' ? (
              <PinnedBlockStage record={heroItem.record} />
            ) : (
              <SpaceCover key={`${heroItem.kind}:${heroItem.id}`} item={heroItem} eager />
            )}
          </div>
        </Link>

        <div className={styles.stageCaption}>
          <div style={{ minWidth: 0 }}>
            <strong className={styles.stageMeta}>{SPACE_KIND_LABEL[heroItem.kind]} · {itemSubtitle(heroItem, now)}</strong>
            <p>全部课件与作品可在对应工坊完整管理；此处专注展示你置顶的代表作。</p>
          </div>
          <Link className={`${styles.btn} ${styles.btnSm} ${styles.btnPrimary}`} to={spaceItemHref(heroItem)}>
            {openLabel} <IconArrowUpRight />
          </Link>
        </div>
      </div>
    </section>
  );
}
