import { useState } from 'react';
import { PageLabPlayer, labDefaults, usePageLabExperimentBridge } from '@/components/ppt-ai/PageLabPlayer';
import type { PageLab } from '@/api/pptAI';
import { richNodeStyle, type SlideRichNodeProps } from './SlideDiagramNode';

function DemoContent({ lab, id, editable }: { lab: PageLab; id: string; editable: boolean }) {
  const [values, setValues] = useState(() => labDefaults(lab));
  const {
    externalCommand,
    aiPulse,
    focusTarget,
    handleTimeChange,
    handlePlayingChange,
    handleUserValues,
  } = usePageLabExperimentBridge({
    lab,
    nodeId: id,
    editable,
    values,
    setValues,
  });

  return (
    <PageLabPlayer
      lab={lab}
      identity={id}
      values={values}
      onValues={handleUserValues}
      editable={editable}
      externalCommand={externalCommand}
      onTimeChange={handleTimeChange}
      onPlayingChange={handlePlayingChange}
      aiPulse={aiPulse}
      focusTarget={focusTarget}
    />
  );
}

export function SlideDemoNode({ node, editing, interactive, clipPath }: SlideRichNodeProps) {
  const lab = node.demo;
  if (!lab) return null;
  return (
    <div
      className="slideRichNode slideDemoNode"
      data-no-pan
      data-scene-demo={node.id}
      data-presentation-snapshot={node.id}
      style={richNodeStyle(node, interactive || editing, clipPath)}
    >
      {editing && interactive && !node.locked && <div className="slideRichGrip">AI 实验</div>}
      <div className="slideRichContent">
        {interactive ? (
          <DemoContent
            key={lab.content_hash}
            lab={lab}
            id={node.id}
            editable={!node.locked && node.viewer_editable !== false}
          />
        ) : (
          <div className="slideDemoPreview">
            <strong>{lab.title}</strong>
            <p>{lab.summary}</p>
          </div>
        )}
      </div>
    </div>
  );
}
