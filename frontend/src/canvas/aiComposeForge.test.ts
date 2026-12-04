import assert from 'node:assert/strict';
import test from 'node:test';

import { findUnconsumedInput, forgeComposeRuleNodes, upstreamProbeSamples, verifyForgedNode } from './aiComposeForge.ts';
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
  assert.match(failure, /输入端口「上游速率」接入两组不同上游数据后输出完全不变/);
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

test('Transformer 连线用头数滑杆和开关的实际取值校验', async () => {
  const inputs = [
    { id: 'head', label: '注意力头数', kind: 'scalar' as const },
    { id: 'mask', label: '因果掩码开关', kind: 'scalar' as const },
  ];
  const plan: AiComposePlan = {
    title: 'Transformer',
    summary: '',
    add_nodes: [
      { ref: 'heads', type: 'slider', params: { v: 1, min: 1, max: 8, step: 1 } },
      { ref: 'mask', type: 'slider', params: { v: 1, min: 0, max: 1, step: 1 } },
      { ...node, rule_spec: { ...node.rule_spec, inputs } },
    ],
    wires: inputs.map(port => ({ from: port.id === 'head' ? 'heads' : 'mask',
      fromPort: 'out', to: node.ref, toPort: port.id })),
  };
  const run: RuleCheckRunner = async (_code, input) => {
    const head = input.inputs.head as { v: number } | undefined;
    const mask = input.inputs.mask as { v: number } | undefined;
    const heads = Math.max(1, Math.round(head?.v ?? 1));
    return { result: respond(heads + Number(Boolean(mask?.v ?? 1)) + input.params.rate!), elapsedMs: 1 };
  };
  const { states } = await forgeComposeRuleNodes(plan, { generate: async () => makePayload(), run });
  assert.equal(states.r1?.status, 'ready', states.r1?.error);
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


test('滑杆上限不在步长网格时使用实际可达的替代值', () => {
  const samples = upstreamProbeSamples({ id: 'rate', label: '速率', kind: 'scalar' },
    { key: 'rate', label: '速率', value: 0.5, min: 0.5, max: 2.2, step: 0.5 });
  assert.deepEqual(samples, [{ kind: 'scalar', v: 0.5 }, { kind: 'scalar', v: 2 }]);
});


test('失败方块单独重试时保留已经通过的方块', async () => {
  const plan: AiComposePlan = {
    title: '分块重试', summary: '', wires: [], add_nodes: [
      { ...node, rule_spec: { ...node.rule_spec!, title: '已通过积木', inputs: [] } },
      { ...node, ref: 'retry', rule_spec: { ...node.rule_spec!, title: '待重试积木', inputs: [] } },
    ],
  };
  const run: RuleCheckRunner = async (_code, input) => ({ result: respond(input.params.rate ?? 0.5), elapsedMs: 1 });
  const first = await forgeComposeRuleNodes(plan, {
    run,
    generate: async ({ prompt }) => {
      if (prompt.startsWith('待重试积木')) throw new Error('模型超时');
      return makePayload();
    },
  });
  assert.equal(first.states.r1?.status, 'ready');
  assert.equal(first.states.retry?.status, 'error');
  assert.equal(first.states.retry?.attempts, 3);
  const retried: string[] = [];
  const second = await forgeComposeRuleNodes(plan, {
    run, onlyRef: 'retry', previous: first.states,
    generate: async ({ prompt }) => { retried.push(prompt); return makePayload(); },
  });
  assert.equal(retried.length, 1);
  assert.match(retried[0]!, /^待重试积木/);
  assert.equal(second.states.r1, first.states.r1);
  assert.equal(second.states.retry?.status, 'ready');
  assert.equal(second.forgedPayloads.size, 2);
});

test('静态检查：已接线但代码从不读取的滑杆被判为假参数', () => {
  const reads = makePayload({
    inputs: [{ id: 'ssthresh', label: '阈值', kind: 'scalar' }],
    code: "function run({ inputs }) { const s = inputs.ssthresh?.v ?? 8; return { data: {}, frames: [] }; }",
  });
  assert.equal(findUnconsumedInput(reads, ['ssthresh']), null);
  const viaParams = makePayload({
    inputs: [{ id: 'ssthresh', label: '阈值', kind: 'scalar' }],
    code: "function run({ params }) { return { data: {}, frames: [] }; }".replace('params }', 'params }) { const _ = params.ssthresh; '),
  });
  assert.equal(findUnconsumedInput(viaParams, ['ssthresh']), null);
  const fake = makePayload({
    inputs: [{ id: 'ssthresh', label: '阈值', kind: 'scalar' }],
    code: "function run() { const ssthresh = 8; return { data: {}, frames: [] }; }",
  });
  const failure = findUnconsumedInput(fake, ['ssthresh']);
  assert.match(failure ?? '', /从未读取 inputs\.ssthresh/);
  assert.match(failure ?? '', /阈值/);
});

test('已验收内核自带 payload：跳过铸造模型，直接校验为 ready', async () => {
  const payload = makePayload();
  const plan: AiComposePlan = {
    title: '内核复用', summary: '',
    add_nodes: [
      { ref: 'slider', type: 'slider', params: { v: 0.2, min: 0, max: 1, step: 0.1 } },
      { ref: 'r1', type: 'aiRuleBlock', params: {},
        rule_spec: { ...node.rule_spec, payload } },
    ],
    wires: [{ from: 'slider', fromPort: 'out', to: 'r1', toPort: 'rate' }],
  };
  let generateCalls = 0;
  const run: RuleCheckRunner = async (_code, input) => {
    const upstream = input.inputs.rate as { v?: number } | undefined;
    const rate = typeof upstream?.v === 'number' ? upstream.v : input.params.rate ?? 0.5;
    return { result: respond(rate), elapsedMs: 1 };
  };
  const { states } = await forgeComposeRuleNodes(plan, {
    generate: async () => { generateCalls += 1; return makePayload(); }, run,
  });
  assert.equal(states.r1?.status, 'ready', states.r1?.error);
  assert.equal(generateCalls, 0, '命中内核时不应调用铸造模型');
});

test('内核 payload 校验失败时回落到正常铸造流程', async () => {
  const badPayload = makePayload({ code: 'function run() { return { data: {}, frames: [] }; }' });
  const plan: AiComposePlan = {
    title: '内核回落', summary: '',
    add_nodes: [
      { ref: 'slider', type: 'slider', params: { v: 0.2, min: 0, max: 1, step: 0.1 } },
      { ref: 'r1', type: 'aiRuleBlock', params: {},
        rule_spec: { ...node.rule_spec, payload: badPayload } },
    ],
    wires: [{ from: 'slider', fromPort: 'out', to: 'r1', toPort: 'rate' }],
  };
  let generateCalls = 0;
  const run: RuleCheckRunner = async (code, input) => {
    if (code.includes('frames: []')) return { result: { data: {}, frames: [] }, elapsedMs: 1 };
    const upstream = input.inputs.rate as { v?: number } | undefined;
    const rate = typeof upstream?.v === 'number' ? upstream.v : input.params.rate ?? 0.5;
    return { result: respond(rate), elapsedMs: 1 };
  };
  const { states } = await forgeComposeRuleNodes(plan, {
    generate: async () => {
      generateCalls += 1;
      return makePayload({ code: 'function run() { return good(); }' });
    }, run,
  });
  assert.equal(states.r1?.status, 'ready', states.r1?.error);
  assert.ok(generateCalls >= 1, '内核失效时应回落调用铸造');
});

test('解构读取输入的规则通过，忽略输入的规则被拦截（动态硬门槛，不靠正则）', async () => {
  // 解构/可选链等合法写法静态正则认不出，但只要真实消费上游数据、双样本输出不同，就应放行。
  const destructured = makePayload({
    code: 'function run({ inputs }) { const { rate } = inputs; return { data: {}, frames: [] }; }',
  });
  const runDestructured: RuleCheckRunner = async (_code, input) => {
    const rate = (input.inputs.rate as { v?: number } | undefined)?.v ?? input.params.rate ?? 0.5;
    return { result: respond(rate), elapsedMs: 1 };
  };
  assert.equal(await verifyForgedNode(node, destructured, ['rate'], { run: runDestructured }), '');
  const ignored = makePayload({ code: 'function run() { return { data: {}, frames: [] }; }' });
  const runIgnored: RuleCheckRunner = async () => ({ result: respond(0.5), elapsedMs: 1 });
  const failure = await verifyForgedNode(node, ignored, ['rate'], { run: runIgnored });
  // 忽略输入必然被拦；可能是独立 controls 扰动先拦，也可能是双样本比对拦，两种都说明“输入未被真实消费”。
  assert.match(failure, /输出无任何变化|输出完全不变/);
});
