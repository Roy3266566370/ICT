import { useCallback, useEffect, useRef, useState } from 'react';
import { PageLabPlayer, labDefaults } from '@/components/ppt-ai/PageLabPlayer';
import {
  registerPageExperiment,
  type AppliedExperimentAction,
  type PageExperimentAction,
} from '@/components/ppt-ai/learning/pageExperimentBridge';
import type { PageLab } from '@/api/pptAI';
import { publicParams } from '@/ppt-ai/runtime/pageLabPlayback';
import { richNodeStyle, type SlideRichNodeProps } from './SlideDiagramNode';

function clampNum(value: number, min?: number, max?: number): number {
  let v = value;
  if (typeof min === 'number' && Number.isFinite(min)) v = Math.max(min, v);
  if (typeof max === 'number' && Number.isFinite(max)) v = Math.min(max, v);
  return v;
}

function DemoContent({ lab, id, editable }: { lab: PageLab; id: string; editable: boolean }) {
  const [values, setValues] = useState(() => labDefaults(lab));
  const [externalTime, setExternalTime] = useState<{ t: number; nonce: number } | undefined>(undefined);
  const valuesRef = useRef(values);
  valuesRef.current = values;
  const timeRef = useRef(0);
  const handleTimeChange = useCallback((t: number) => {
    timeRef.current = t;
  }, []);

  useEffect(() => {
    if (!editable) return;
    const exposed = publicParams(lab);
    return registerPageExperiment({
      nodeId: id,
      getState: () => ({
        node_id: id,
        kind: 'demo',
        title: lab.title || 'AI 交互实验',
        params: exposed.map((p) => ({
          key: p.id,
          label: p.label,
          value: valuesRef.current[p.id] ?? p.default,
          min: p.min,
          max: p.max,
          step: p.step,
          unit: p.unit,
        })),
        presets: [],
        has_timeline: Boolean(lab.timeline),
        timeline_t: lab.timeline ? Number(timeRef.current.toFixed(3)) : undefined,
      }),
      takeSnapshot: () => ({ values: { ...valuesRef.current }, t: timeRef.current }),
      restoreSnapshot: (snap) => {
        const saved = snap as { values: Record<string, number>; t: number };
        if (!saved) return;
        valuesRef.current = { ...saved.values };
        setValues({ ...saved.values });
        if (lab.timeline) {
          timeRef.current = saved.t;
          setExternalTime((prev) => ({ t: saved.t, nonce: (prev?.nonce ?? 0) + 1 }));
        }
      },
      applyAction: (action: PageExperimentAction): AppliedExperimentAction | null => {
        if (action.type === 'reset') {
          const defaults = labDefaults(lab);
          valuesRef.current = defaults;
          setValues(defaults);
          if (lab.timeline) {
            timeRef.current = 0;
            setExternalTime((prev) => ({ t: 0, nonce: (prev?.nonce ?? 0) + 1 }));
          }
          return { node_id: id, title: lab.title || 'AI 交互实验', type: 'reset', description: '已重置参数与时间轴' };
        }
        if (action.type === 'set_time' && lab.timeline && typeof action.t === 'number' && Number.isFinite(action.t)) {
          const nextT = clampNum(action.t, 0, 1);
          timeRef.current = nextT;
          setExternalTime((prev) => ({ t: nextT, nonce: (prev?.nonce ?? 0) + 1 }));
          return {
            node_id: id,
            title: lab.title || 'AI 交互实验',
            type: 'set_time',
            description: `时间轴进度调至 ${Math.round(nextT * 100)}%`,
          };
        }
        if (action.type === 'set_params' && action.params) {
          const byId = new Map(exposed.map((p) => [p.id, p]));
          const next = { ...valuesRef.current };
          const labels: string[] = [];
          for (const [k, raw] of Object.entries(action.params)) {
            const spec = byId.get(k);
            if (!spec || typeof raw !== 'number' || !Number.isFinite(raw)) continue;
            const clamped = clampNum(raw, spec.min, spec.max);
            next[k] = clamped;
            labels.push(`${spec.label} = ${Number(clamped.toFixed(4))}${spec.unit || ''}`);
          }
          if (!labels.length) return null;
          valuesRef.current = next;
          setValues(next);
          return {
            node_id: id,
            title: lab.title || 'AI 交互实验',
            type: 'set_params',
            description: labels.join('，'),
          };
        }
        return null;
      },
    });
  }, [editable, id, lab]);

  return (
    <PageLabPlayer
      lab={lab}
      identity={id}
      values={values}
      onValues={setValues}
      editable={editable}
      externalTime={externalTime}
      onTimeChange={handleTimeChange}
    />
  );
}

export function SlideDemoNode({ node, editing, interactive }: SlideRichNodeProps) {
  const lab = node.demo;
  if (!lab) return null;
  return <div className="slideRichNode slideDemoNode" data-no-pan data-scene-demo={node.id}
    data-presentation-snapshot={node.id} style={richNodeStyle(node, interactive || editing)}>
    {editing && interactive && !node.locked && <div className="slideRichGrip">AI 实验</div>}
    <div className="slideRichContent">
      {interactive
        ? <DemoContent key={lab.content_hash} lab={lab} id={node.id} editable={!node.locked && node.viewer_editable !== false}/>
        : <div className="slideDemoPreview"><strong>{lab.title}</strong><p>{lab.summary}</p></div>}
    </div>
  </div>;
}
