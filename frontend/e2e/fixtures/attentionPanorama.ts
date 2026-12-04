import type { AiRuleBlockPayload } from '../../src/canvas/aiRuleBlock.ts';

export const attentionPanorama: AiRuleBlockPayload = {
  version: 1,
  title: '缩放点积注意力对照',
  prompt: '固定 Q、K，对照缩放前后的注意力权重。',
  summary: '两组使用相同的 Q 和 K，逐行比较 Softmax 权重。',
  preferredView: 'panels',
  controls: [
    { key: 'scale', label: '缩放系数', value: 1, min: 0.5, max: 2, step: 0.5 },
    { key: 'mask', label: '因果掩码', value: 0, min: 0, max: 1, step: 1 },
    { key: 'heads', label: '注意力头数', value: 1, min: 1, max: 2, step: 1 },
  ],
  presets: [
    { label: '完整注意力', params: { scale: 1, mask: 0, heads: 1 } },
    { label: '因果注意力', params: { scale: 1, mask: 1, heads: 1 } },
  ],
  inputs: [
    { id: 'scale', label: '缩放系数', kind: 'scalar' },
    { id: 'mask', label: '因果掩码', kind: 'scalar' },
    { id: 'heads', label: '注意力头数', kind: 'scalar' },
  ],
  outputs: [{ id: 'frames', label: '权重对照', kind: 'customFrames' }],
  code: String.raw`
function run({ params, inputs }) {
  const scale = inputs.scale?.v ?? params.scale ?? 1;
  const mask = (inputs.mask?.v ?? params.mask ?? 0) === 1;
  const heads = Math.max(1, Math.round(inputs.heads?.v ?? params.heads ?? 1));
  const base = [[1, 0], [0, 1]];
  // 多头：第 2 个头使用交换 K 特征后的同一组 Q/K，保证 head=1→2 产生可观测的权重差异。
  const q = base;
  const k = heads > 1 ? base.map((row) => [row[1], row[0]]) : base;
  const dots = q.map(query => k.map(key => query.reduce((sum, x, i) => sum + x * key[i], 0)));
  function weights(factor) {
    return dots.map((row, r) => {
      const exps = row.map((logit, c) => mask && c > r ? 0 : Math.exp(logit * factor));
      const total = exps.reduce((sum, value) => sum + value, 0);
      return exps.map(value => value / total);
    });
  }
  const a = weights(1);
  const b = weights(scale / Math.sqrt(base[0].length));
  const labels = { rowLabels: ['Q₁', 'Q₂'], colLabels: ['K₁', 'K₂'], min: 0, max: 1 };
  return { data: { outputs: { frames: true } }, frames: [{
    title: '注意力权重',
    caption: '两组共享 Q、K 和因果掩码。每一行的权重和为 1。',
    panels: [
      { title: 'A · 原始点积', tone: 'warm', connectorToNext: '× scale / √dₖ', grid: { ...labels, palette: 'warm', cells: a } },
      { title: 'B · 缩放点积', tone: 'cool', grid: { ...labels, palette: 'cool', cells: b } },
    ],
  }] };
}`,
};
