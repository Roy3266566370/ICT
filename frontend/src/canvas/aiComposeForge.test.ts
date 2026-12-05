import assert from 'node:assert/strict';
import test from 'node:test';

import { forgeComposeRuleNodes, upstreamProbeSamples, verifyForgedNode } from './aiComposeForge.ts';
import type { RuleCheckRunner } from './aiRuleVerify.ts';
import type { AiComposePlan } from './aiCompose.ts';
import type { AiRuleBlockPayload } from './aiRuleBlock.ts';

function makePayload(overrides: Partial<AiRuleBlockPayload> = {}): AiRuleBlockPayload {
  return {
    version: 1, prompt: '计算趋势', title: '趋势积木', summary: '',
    controls: [{ key: 'rate', label: '速率', value: 0.5, min: 0, max: 1, step: 0.1 }],
    presets: [{ label: '低速', params: { rate: 0.2 } }, { label: '高速', params: { rate: 0.8 } }],
    preferredView: 'chart',
    inputs: [{ id: 'rate', label: '上游速率', kind: 'scalar' }],
    outputs: [{ id: 'trend', label: '趋势', kind: 'series' }],
    code: 'function run() { return { data: {}, frames: [] }; }',
    ...overrides,
  };
}

function respond(rate: number) {
  return {
    data: { outputs: { trend: [rate, rate + 1] } },
    frames: [{ title: `速率 ${rate}`, summary: `趋势 ${rate}`, series: [{ label: '趋势', values: [rate, rate + 1] }] }],
  };
}

const node = { ref: 'r1', type: 'aiRuleBlock' as const, params: {},
  rule_spec: { prompt: '计算趋势', title: '趋势积木', preferredView: 'chart' as const,
    inputs: [{ id: 'rate', label: '上游速率', kind: 'scalar' as const }],
    outputs: [{ id: 'trend', label: '趋势', kind: 'series' as const }] } };

test('upstreamProbeSamples: 为标量/序列/矩阵/函数生成两组明显不同的样本', () => {
  const scalar = upstreamProbeSamples({ id: 'rate', label: '速率', kind: 'scalar' });
  assert.deepEqual(scalar, [{ kind: 'scalar', v: 0.2 }, { kind: 'scalar', v: 0.8 }]);
  const series = upstreamProbeSamples({ id: 'curve', label: '曲线', kind: 'series' });
  assert.notDeepEqual(series?.[0], series?.[1]);
  const matrix = upstreamProbeSamples({ id: 'm', label: '矩阵', kind: 'matrix2' });
  assert.notDeepEqual(matrix?.[0], matrix?.[1]);
  const fn = upstreamProbeSamples({ id: 'f', label: '函数', kind: 'function' });
  assert.notDeepEqual(fn?.[0], fn?.[1]);
  assert.equal(upstreamProbeSamples({ id: 'b', label: '质点', kind: 'body' }), null);
});

test('第二关：声明了输入口却忽略上游数据的积木被拦截', async () => {
  const ignoreUpstream: RuleCheckRunner = async (_code, input) => ({
    result: respond(input.params.rate ?? 0.5), elapsedMs: 1,
  });
  const failure = await verifyForgedNode(node, makePayload(), ['rate'], { run: ignoreUpstream });
  assert.match(failure, /输入端口「上游速率」接入不同上游数据（0.2、0.8）后输出完全不变/);
  assert.match(failure, /inputs\.rate/);
});

test('第二关：真实消费上游数据的积木通过', async () => {
  const useUpstream: RuleCheckRunner = async (_code, input) => {
    const upstream = input.inputs.rate as { v?: number } | undefined;
    const rate = typeof upstream?.v === 'number' ? upstream.v : input.params.rate ?? 0.5;
    return { result: respond(rate), elapsedMs: 1 };
  };
  assert.equal(await verifyForgedNode(node, makePayload(), ['rate'], { run: useUpstream }), '');
});

test('只更新标题和曲线图例的输入不能冒充联动', async () => {
  const run: RuleCheckRunner = async (_code, input) => {
    const rate = input.inputs.rate as { v: number } | undefined;
    if (!rate) return { result: respond(input.params.rate!), elapsedMs: 1 };
    return { result: { data: { outputs: { trend: [1, 2] } },
      frames: [{ title: String(rate.v), summary: String(rate.v), series: [{ label: String(rate.v), values: [1, 2] }] }] },
    elapsedMs: 1 };
  };
  assert.match(await verifyForgedNode(node, makePayload(), ['rate'], { run }), /输出完全不变/);
});

test('简洁编排也使用滑杆真实端点抽查离散树数', async () => {
  const run: RuleCheckRunner = async (_code, input) => {
    const upstream = input.inputs.rate as { v?: number } | undefined;
    return { result: respond(upstream ? Math.max(1, Math.round(upstream.v!)) : input.params.rate!), elapsedMs: 1 };
  };
  const plan: AiComposePlan = {
    title: '树数实验', summary: '',
    add_nodes: [node, { ref: 'trees', type: 'slider', params: { min: 1, max: 12, step: 1, v: 6 } }],
    wires: [{ from: 'trees', fromPort: 'out', to: 'r1', toPort: 'rate' }],
  };
  const { states } = await forgeComposeRuleNodes(plan, { generate: async () => makePayload(), run });
  assert.equal(states.r1?.status, 'ready');
});

test('使用真实训练输出检验联动，只重试忽略该序列的评估块', async () => {
  const evaluation = { ...node, ref: 'eval', rule_spec: { ...node.rule_spec, title: '评估',
    inputs: [{ id: 'scores', label: '真实误差', kind: 'series' as const }] } };
  const plan: AiComposePlan = {
    title: '串联误差', summary: '',
    add_nodes: [node, evaluation, { ref: 'slider', type: 'slider', params: { min: 0, max: 1, step: 0.1, v: 0 } }],
    wires: [{ from: 'slider', fromPort: 'out', to: 'r1', toPort: 'rate' },
      { from: 'r1', fromPort: 'trend', to: 'eval', toPort: 'scores' }],
  };
  const calls: string[] = [];
  const feedback: string[] = [];
  const run: RuleCheckRunner = async (code, input) => {
    const rate = input.inputs.rate as { v: number } | undefined;
    const scores = input.inputs.scores as { values: number[] } | undefined;
    const value = scores ? (code === 'bad evaluation' && scores.values[0]! >= 10 ? 0 : scores.values[0]!)
      : rate ? 10 + rate.v : input.params.rate!;
    return { result: respond(value), elapsedMs: 1 };
  };
  const { states } = await forgeComposeRuleNodes(plan, {
    generate: async (input) => {
      const isEvaluation = input.prompt.startsWith('评估');
      calls.push(isEvaluation ? 'evaluation' : 'training');
      if (input.last_error) feedback.push(input.last_error);
      return makePayload({ code: isEvaluation && !input.last_error ? 'bad evaluation' : 'ok' });
    }, run,
  });
  assert.deepEqual(calls, ['training', 'evaluation', 'evaluation']);
  assert.match(feedback[0] ?? '', /真实误差.*10.*11/);
  assert.equal(states.r1?.status, 'ready');
  assert.equal(states.eval?.status, 'ready');
});

test('误差评估必须保留上游曲线并以真实末项作为最终误差', async () => {
  const inputs = [{ id: 'errors', label: '误差序列', kind: 'series' as const }];
  const evaluation = { ...node, rule_spec: { ...node.rule_spec, inputs, preserve_series_input: 'errors' } };
  const payload = makePayload({ inputs });
  const runWith = (corrupt: (values: number[]) => number[]): RuleCheckRunner => async (_code, input) => {
    const upstream = input.inputs.errors as { values: number[] } | undefined;
    if (!upstream) return { result: respond(input.params.rate!), elapsedMs: 1 };
    const values = corrupt(upstream.values);
    return { result: { data: { value: values.at(-1), outputs: { trend: values } },
      frames: [{ title: '误差', series: [{ label: '误差', values }] }] }, elapsedMs: 1 };
  };
  assert.equal(await verifyForgedNode(evaluation, payload, ['errors'], { run: runWith(v => v) }), '');
  assert.match(await verifyForgedNode(evaluation, payload, ['errors'], { run: runWith(v => v.slice(1)) }), /原始序列/);
});

test('铸造队列：有限并发 2，逐块状态推进到通过', async () => {
  const plan: AiComposePlan = {
    title: '批量铸造',
    summary: '四块规则并发铸造',
    add_nodes: Array.from({ length: 4 }, (_, index) => ({
      ref: `r${index}`,
      type: 'aiRuleBlock',
      rule_spec: { title: `规则 ${index}`, prompt: '计算趋势', preferredView: 'chart' as const,
        inputs: [], outputs: [{ id: 'trend', label: '趋势', kind: 'series' as const }] },
    })),
    wires: [],
  };
  let active = 0;
  let maxActive = 0;
  const seen: string[][] = [];
  const run: RuleCheckRunner = async (_code, input) => ({
    result: respond(input.params.rate ?? 0.5), elapsedMs: 1,
  });
  const { states } = await forgeComposeRuleNodes(plan, {
    generate: async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 8));
      active -= 1;
      return makePayload();
    },
    run,
    onProgress: (next) => seen.push(Object.values(next).map((state) => state.status)),
  });
  assert.equal(maxActive, 2);
  assert.ok(Object.values(states).every((state) => state.status === 'ready'));
  assert.ok(seen.some((statuses) => statuses.includes('forging')));
  assert.ok(seen.some((statuses) => statuses.includes('verifying')));
});

test('多轮增量：ref 与 rule_spec 未变化的已通过积木直接复用，不重复消耗生成配额', async () => {
  const plan: AiComposePlan = {
    title: '增量方案',
    summary: '',
    add_nodes: [node],
    wires: [],
  };
  let calls = 0;
  const generate = async () => {
    calls += 1;
    return makePayload();
  };
  const run: RuleCheckRunner = async (_code, input) => ({
    result: respond(input.params.rate ?? 0.5), elapsedMs: 1,
  });
  const first = await forgeComposeRuleNodes(plan, { generate, run });
  assert.equal(calls, 1);
  assert.equal(first.states.r1?.status, 'ready');

  const extended: AiComposePlan = { ...plan, add_nodes: [...plan.add_nodes, {
    ref: 'r2', type: 'aiRuleBlock',
    rule_spec: { title: '新指标', prompt: '计算指标', preferredView: 'chart',
      inputs: [], outputs: [{ id: 'trend', label: '趋势', kind: 'series' }] },
  }] };
  const second = await forgeComposeRuleNodes(extended, {
    generate, run, previous: first.states, previousPlan: plan,
  });
  assert.equal(calls, 2);
  assert.equal(second.states.r1?.status, 'ready');
  assert.equal(second.states.r2?.status, 'ready');
});
