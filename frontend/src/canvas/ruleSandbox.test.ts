import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { attentionPanorama } from '../../e2e/fixtures/attentionPanorama.ts';
import { parseAiRulePayload, serializeAiRulePayload } from './aiRuleBlock.ts';
import { findNonFinitePath, RuleSandboxError, runRuleInSandbox, sanitizePipelineResult, RULE_WORKER_SOURCE } from './ruleSandbox.ts';

function resultOf(frames: number, rows = 1, nodes = 1): unknown {
  return {
    data: { ok: true },
    frames: Array.from({ length: frames }, (_, index) => ({
      title: `第 ${index} 帧`,
      summary: '测试帧',
      columns: ['x', 'y'],
      rows: Array.from({ length: rows }, (_, row) => [row, row * 2]),
      graph: {
        nodes: Array.from({ length: nodes }, (_, node) => ({ id: `n${node}`, label: `N${node}`, x: node, y: node, active: node === 0 })),
        edges: Array.from({ length: Math.max(0, nodes - 1) }, (_, node) => ({ from: `n${node}`, to: `n${node + 1}` })),
      },
    })),
  };
}

test('规则输出会截断超大帧、行与节点，并清洗非有限数值', () => {
  const result = sanitizePipelineResult({
    ...resultOf(260, 260, 140),
    frames: [{
      title: '非有限值',
      summary: '测试',
      rows: [[Number.NaN, Number.POSITIVE_INFINITY, true]],
      series: [{ label: 's', values: [1, Number.NaN, 3] }],
    }],
  });
  assert.equal(result.frames.length, 1);
  assert.deepEqual(result.frames[0]!.rows, [['—', '—', '是']]);
  assert.deepEqual(result.frames[0]!.series?.[0]?.values, [1, 0, 3]);
  const capped = sanitizePipelineResult(resultOf(260, 260, 140));
  assert.equal(capped.frames.length, 200);
  assert.equal(capped.frames[0]!.rows?.length, 200);
  assert.equal(capped.frames[0]!.graph?.nodes.length, 120);
});

test('拓扑图保留数字节点编号、边端点和权重', () => {
  const { frames: [frame] } = sanitizePipelineResult({ frames: [{
    title: '跳过边 0-1',
    graph: {
      nodes: [{ id: 0, label: 0, x: 20, y: 50 }, { id: '1', x: 80, y: 50 }, { id: Infinity }],
      edges: [{ from: 0, to: 1, label: 4, active: true }],
    },
  }] });
  assert.deepEqual(frame!.graph, {
    nodes: [
      { id: '0', label: '0', x: 20, y: 50, active: false },
      { id: '1', label: '1', x: 80, y: 50, active: false },
    ],
    edges: [{ from: '0', to: '1', label: '4', active: true }],
  });
});

test('generated chart frames render all series when nested under chart', () => {
  const rabbit = { label: '兔', values: [10, 8] };
  const fox = { label: '狐', values: [5, 6] };
  const result = sanitizePipelineResult({ frames: [
    { chart: { series: [rabbit, fox] } },
    { series: [fox], chart: { series: [rabbit] } },
  ] });
  assert.deepEqual(result.frames.map((frame) => frame.series), [[rabbit, fox], [fox]]);
});

test('沙箱拒绝浏览器、网络与异步能力，并给出明确错误', async () => {
  await assert.rejects(runRuleInSandbox('function run(){ return fetch("/") }', { text: '', params: {}, upstream: [] }), (error) => {
    return error instanceof RuleSandboxError && error.code === 'runtime' && /禁用/.test(error.message);
  });
  await assert.rejects(runRuleInSandbox('async function run(){ return {} }', { text: '', params: {}, upstream: [] }), (error) => {
    return error instanceof RuleSandboxError && error.code === 'runtime';
  });
  assert.match(RULE_WORKER_SOURCE, /沙箱禁止访问/);
});

test('Worker 超时会终止并返回 计算超时', async () => {
  let terminated = false;
  await assert.rejects(runRuleInSandbox('function run(){ return { frames: [] } }', { text: '', params: {}, upstream: [] }, {
    timeoutMs: 25,
    workerFactory: () => ({
      onmessage: null,
      onerror: null,
      postMessage() { /* never reply */ },
      terminate() { terminated = true; },
    }),
  }), (error) => error instanceof RuleSandboxError && error.code === 'timeout' && /计算超时/.test(error.message));
  assert.equal(terminated, true);
});

test('严格有限数模式定位 NaN 路径并拒绝输出', async () => {
  assert.equal(findNonFinitePath({ frames: [{ values: [1, Number.POSITIVE_INFINITY] }] }), 'frames[0].values[1]');
  assert.equal(findNonFinitePath({ data: { outputs: { price: Number.NaN } } }), 'data.outputs.price');
  assert.equal(findNonFinitePath({ ok: [1, 'two', null] }), null);
  await assert.rejects(runRuleInSandbox('function run(){}', { text: '', params: {}, upstream: [] }, {
    timeoutMs: 100,
    strictFinite: true,
    workerFactory: () => {
      const worker = {
        onmessage: null as ((event: MessageEvent) => void) | null,
        onerror: null as ((event: ErrorEvent) => void) | null,
        postMessage(message: unknown) {
          const token = (message as { nonce: string }).nonce;
          queueMicrotask(() => worker.onmessage?.({
            data: {
              type: 'result', nonce: token, elapsedMs: 1,
              output: { data: {}, frames: [{ title: 'x', series: [{ label: 'y', values: [1, Number.NaN] }] }] },
            },
          } as MessageEvent));
        },
        terminate() {},
      };
      return worker;
    },
  }), (error) => error instanceof RuleSandboxError && error.code === 'output'
    && /非有限数值/.test(error.message) && /frames\[0\]\.series\[0\]\.values\[1\]/.test(error.message));
});

test('Worker 成功结果经过校验后返回，运行时错误拒绝', async () => {
  const success = await runRuleInSandbox('function run(){ return { data: {}, frames: [] } }', { text: '', params: {}, upstream: [] }, {
    timeoutMs: 100,
    workerFactory: () => {
      const worker = {
        onmessage: null as ((event: MessageEvent) => void) | null,
        onerror: null as ((event: ErrorEvent) => void) | null,
        postMessage(message: unknown) {
          const token = (message as { nonce: string }).nonce;
          queueMicrotask(() => worker.onmessage?.({ data: { type: 'result', nonce: token, output: resultOf(2), elapsedMs: 1.2 } } as MessageEvent));
        },
        terminate() {},
      };
      return worker;
    },
  });
  assert.equal(success.result.frames.length, 2);
  assert.equal(success.elapsedMs, 1.2);
  await assert.rejects(runRuleInSandbox('function run(){ return { frames: [] } }', { text: '', params: {}, upstream: [] }, {
    timeoutMs: 100,
    workerFactory: () => {
      const worker = {
        onmessage: null as ((event: MessageEvent) => void) | null,
        onerror: null as ((event: ErrorEvent) => void) | null,
        postMessage(message: unknown) {
          const token = (message as { nonce: string }).nonce;
          queueMicrotask(() => worker.onmessage?.({ data: { type: 'error', nonce: token, message: '测试运行错误' } } as MessageEvent));
        },
        terminate() {},
      };
      return worker;
    },
  }), (error) => error instanceof RuleSandboxError && error.code === 'runtime' && /测试运行错误/.test(error.message));
});

test('Worker 顶层移除网络与构造器入口，原型链也拿不到 fetch', () => {
  const messages: Array<Record<string, unknown>> = [];
  const sandbox: Record<string, unknown> = {
    performance: { now: () => 2 },
    fetch: () => { throw new Error('fetch must be removed'); },
    XMLHttpRequest: class {},
    WebSocket: class {},
    postMessage(message: unknown) { messages.push(message as Record<string, unknown>); },
  };
  sandbox.self = sandbox;
  runInNewContext(RULE_WORKER_SOURCE, sandbox);
  const workerSelf = sandbox.self as Record<string, unknown>;
  for (const name of ['fetch', 'XMLHttpRequest', 'WebSocket', 'postMessage', 'setTimeout', 'Function', 'Date', 'performance', 'crypto']) {
    assert.equal(workerSelf[name], undefined, `${name} 应从 Worker 全局移除`);
  }
  const onmessage = workerSelf.onmessage as (event: { data: unknown }) => void;
  assert.equal(typeof onmessage, 'function');

  onmessage({ data: {
    type: 'run',
    code: 'function run(){ return { frames: [{ title: "ok", summary: "s" }] }; }',
    input: { text: '', params: {}, upstream: [] },
    nonce: 'normal',
  } });
  assert.equal(messages[0]?.type, 'result');
  assert.deepEqual((messages[0]?.output as { frames: Array<{ title: string }> }).frames[0]?.title, 'ok');

  onmessage({ data: {
    type: 'run',
    code: 'function run(){ return { frames: [{ title: String(({}).constructor.constructor("return self.fetch")()) }] }; }',
    input: { text: '', params: {}, upstream: [] },
    nonce: 'prototype',
  } });
  assert.equal(messages[1]?.type, 'result');
  assert.equal((messages[1]?.output as { frames: Array<{ title: string }> }).frames[0]?.title, 'undefined');
});

test('清洗图元、颜色及最大网格，忽略越界高亮', () => {
  const [frame] = sanitizePipelineResult({ frames: [{
    shapes: { viewBox: [10, 9999], items: Array.from({ length: 170 }, () => ({
      kind: 'circle', cx: 20, cy: NaN, r: 5, fill: 'url(https://example.invalid)', stroke: '#abc',
    })) },
    grid: { cells: Array.from({ length: 35 }, () => Array(36).fill(Infinity)), activeCell: [0, 32], palette: 'bad' },
  }] }).frames;
  assert.deepEqual(frame?.shapes?.viewBox, [100, 800]);
  assert.equal(frame?.shapes?.items.length, 160);
  assert.equal(frame?.shapes?.items[0]?.fill, undefined);
  assert.equal(frame?.shapes?.items[0]?.stroke, '#abc');
  assert.equal(frame?.grid?.cells.length, 32);
  assert.deepEqual(frame?.grid?.cells[0], Array(32).fill(0));
  assert.equal(frame?.grid?.palette, 'heat');
  assert.equal(frame?.grid?.activeCell, undefined);
});

test('Worker 的 rand 可复现且能同时读取上游数据', async () => {
  const code = 'function run({ upstream, rand }) { return { data: { v: upstream[0].v, r: rand() }, frames: [{}] }; }';
  const run = (seed: number) => runRuleInSandbox(code, { text: '', params: { seed }, upstream: [{ kind: 'scalar', v: 9 }] }, {
    workerFactory(source) {
      const worker = {
        onmessage: null as ((event: MessageEvent) => void) | null,
        onerror: null,
        postMessage(data: unknown) {
          const sandbox = { self: { postMessage: (reply: unknown) => worker.onmessage?.({ data: reply } as MessageEvent) } };
          runInNewContext(source, sandbox);
          (sandbox.self as unknown as { onmessage: (event: { data: unknown }) => void }).onmessage({ data });
        },
        terminate() {},
      };
      return worker;
    },
  });
  const { result } = await run(12);
  assert.equal(result.data.v, 9);
  assert.deepEqual((await run(12)).result.data, result.data);
  assert.notEqual((await run(13)).result.data.r, result.data.r);
});

test('稀疏热图保留原坐标，空单元以零填充', () => {
  const cells: number[][] = [];
  cells[1] = [];
  cells[1][2] = 7;
  const [frame] = sanitizePipelineResult({ frames: [{ grid: { cells, activeCell: [1, 2] } }] }).frames;
  assert.deepEqual(frame?.grid?.cells, [[], [0, 0, 7]]);
  assert.deepEqual(frame?.grid?.activeCell, [1, 2]);
});

test('复合面板清洗保留有效热图和曲线，限制尺寸与文案', () => {
  const line = { label: '轨迹', values: Array(230).fill(1) };
  const { frames: [frame] } = sanitizePipelineResult({ frames: [{
    caption: '图'.repeat(170),
    panels: [
      { title: '空', grid: { cells: [[]] } },
      { title: 'A'.repeat(50), tone: 'injected', extra: true, grid: { cells: Array(20).fill(Array(20).fill(1)), palette: 'unsafe' }, series: [line] },
      { title: 'B', grid: { cells: [] }, series: Array(8).fill(line) },
      { title: '截断', series: [line] },
    ],
  }] });
  assert.equal(frame!.caption!.length, 160);
  assert.equal(frame!.panels!.length, 2);
  const [a, b] = frame!.panels!;
  assert.ok(a?.grid && b?.series);
  assert.equal(a.title.length, 48);
  assert.equal(a.tone, undefined);
  assert.equal(Object.hasOwn(a, 'extra'), false);
  assert.equal(a.series, undefined);
  assert.equal(a.grid.palette, 'heat');
  assert.equal(a.grid.cells.length, 16);
  assert.equal(a.grid.cells[0]!.length, 16);
  assert.equal(b.series.length, 6);
  assert.equal(b.series[0]!.values.length, 200);
});

test('跨帧复合面板预算在清洗前检查', () => {
  const frame = { caption: '图'.repeat(2000) };
  assert.throws(() => sanitizePipelineResult({ frames: Array(60).fill(frame) }),
    (error) => error instanceof RuleSandboxError && error.code === 'output' && /frames\[\d+\].caption/.test(error.message));
});

function postThroughWorker(source: string, data: unknown, postMessage: (reply: unknown) => void) {
  const self = { postMessage } as { postMessage: typeof postMessage; onmessage: (event: { data: unknown }) => void };
  runInNewContext(source, { self });
  self.onmessage({ data });
}

test('Worker 在回传前定位复合面板 NaN 和跨帧超限', () => {
  for (const [code, path] of [
    ['function run() { return { frames: [{ panels: [{ grid: { cells: [[NaN]] } }] }] }; }', 'frames[0].panels[0].grid.cells[0][0]'],
    ['function run() { return { frames: Array(60).fill({ caption: "图".repeat(2000) }) }; }', '.caption'],
  ] as const) {
    let response: { type: string; message: string; output?: unknown } | undefined;
    postThroughWorker(RULE_WORKER_SOURCE, { type: 'run', code, input: { params: {} }, strictFinite: true },
      (reply) => { response = reply as typeof response; });
    assert.equal(response?.type, 'outputError');
    assert.ok(response?.message.includes(path));
    assert.equal(response?.output, undefined);
  }
});

test('Transformer 固定样板经载荷往返和 Worker 验证 A/B 权重与上游掩码', async () => {
  const payload = parseAiRulePayload(serializeAiRulePayload(attentionPanorama));
  assert.equal(payload?.preferredView, 'panels');
  const weights = async (scale: number, mask: number, heads = 1) => {
    const { result } = await runRuleInSandbox(payload!.code, {
      text: '', params: { scale: 1, mask: 0, heads: 1 },
      upstream: [], inputs: { scale: { v: scale }, mask: { v: mask }, heads: { v: heads } },
    }, {
      strictFinite: true,
      workerFactory(source) {
        return {
          onmessage: null, onerror: null, terminate() {},
          postMessage(data) {
            postThroughWorker(source, data, (reply) => this.onmessage?.({ data: structuredClone(reply) } as MessageEvent));
          },
        };
      },
    });
    return result.frames[0]!.panels!.map((panel) => panel.grid!.cells);
  };
  const [a, b] = await weights(1, 0);
  assert.ok(Math.abs(a![0]![0]! - 0.7310586) <= 1e-6);
  assert.ok(Math.abs(b![0]![0]! - 0.6697615) <= 1e-6);
  const [scaledA, scaledB] = await weights(2, 0);
  assert.deepEqual(scaledA, a);
  assert.notDeepEqual(scaledB, b);
  for (const [first, second] of await weights(1, 1)) {
    assert.equal(first![1], 0);
    for (const row of [first!, second!]) assert.ok(Math.abs(row.reduce((sum, v) => sum + v, 0) - 1) <= 1e-6);
  }
  // 头数从 1 调到 2 必须真实改变面板数值，不能只改标题或文案。
  const [headOneA, headOneB] = await weights(1, 0, 1);
  const [headTwoA, headTwoB] = await weights(1, 0, 2);
  assert.notDeepEqual(headTwoA, headOneA);
  assert.notDeepEqual(headTwoB, headOneB);
  for (const row of [...headTwoA!, ...headTwoB!]) {
    assert.ok(Math.abs(row.reduce((sum, v) => sum + v, 0) - 1) <= 1e-6);
  }
});
