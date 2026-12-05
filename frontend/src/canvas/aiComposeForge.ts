import { assertFrameQuality, controlProbeValues, verifyAiRulePayload, type RuleCheckRunner } from './aiRuleVerify.ts';
import type { AiComposePlan, ComposeExistingNode, ComposePlanNode } from './aiCompose.ts';
import { defaultAiRuleParams, RULE_FRAMES_PORT, type AiRuleBlockPayload, type AiRuleInputPort } from './aiRuleBlock.ts';
import { ruleAuxiliaryOutputs, ruleNamedInputs, serializeUpstreamValue } from './aiRulePorts.ts';
import { runRuleInSandbox } from './ruleSandbox.ts';
import type { PortValue } from './types.ts';
import type { PipelineResult } from './lab408PipelineTypes.ts';

export interface ForgeNodeState {
  ref: string;
  title: string;
  status: 'pending' | 'forging' | 'verifying' | 'ready' | 'error';
  payload?: AiRuleBlockPayload;
  error?: string;
  attempts: number;
}

type GenerateRule = typeof import('@/api/workshopAi')['generateAiRuleBlock'];

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : '请求失败，请稍后重试';
}

interface ForgeOptions {
  signal?: AbortSignal;
  onProgress?: (states: Record<string, ForgeNodeState>) => void;
  existingNodes?: readonly ComposeExistingNode[];
  existingSliders?: readonly ComposePlanNode[];
  onlyRef?: string;
  previous?: Readonly<Record<string, ForgeNodeState>>;
  /** 多轮增量：ref 与 rule_spec 未变化的已通过积木直接复用，不重复消耗模型配额 */
  previousPlan?: AiComposePlan;
  /** 测试注入点 */
  generate?: GenerateRule;
  run?: RuleCheckRunner;
}

export function withForgeContract(payload: AiRuleBlockPayload, spec: NonNullable<ComposePlanNode['rule_spec']>): AiRuleBlockPayload {
  return { ...payload, inputs: spec.inputs, outputs: spec.outputs,
    namedOut: spec.outputs.some((port) => port.id === 'out' && port.kind !== 'customFrames') };
}

/** 为一组上游端口构造两份明显不同的样本，用于验真积木是否真实消费上游数据。 */
export function upstreamProbeSamples(port: AiRuleInputPort): [PortValue, PortValue] | null {
  switch (port.kind) {
    case 'scalar':
      return [{ kind: 'scalar', v: 0.2 }, { kind: 'scalar', v: 0.8 }];
    case 'series':
      return [
        { kind: 'series', title: '样本 A', labels: ['1', '2', '3'], values: [1, 2, 3] },
        { kind: 'series', title: '样本 B', labels: ['1', '2', '3'], values: [3, 1, 4] },
      ];
    case 'matrix2':
      return [
        { kind: 'matrix2', a: 1, b: 0, c: 0, d: 1 },
        { kind: 'matrix2', a: 2, b: 0.5, c: -0.5, d: 1.5 },
      ];
    case 'function':
      return [
        { kind: 'function', expression: 'x', a: 1, b: 0, c: 0 },
        { kind: 'function', expression: 'x^2', a: 1, b: 0, c: 0 },
      ];
    default:
      return null;
  }
}

function buildUpstream(
  ports: readonly AiRuleInputPort[],
  variants: ReadonlyMap<string, readonly PortValue[]>,
  variantOf: (portId: string) => number,
): { upstream: Record<string, unknown>[]; inputs: Record<string, unknown> } {
  const inputs: Record<string, unknown> = Object.create(null);
  const upstream: Record<string, unknown>[] = [];
  for (const port of ports) {
    const pair = variants.get(port.id);
    if (!pair) continue;
    const serialized = serializeUpstreamValue(pair[variantOf(port.id)]);
    if (!serialized) continue;
    inputs[port.id] = serialized;
    upstream.push({ ...serialized, port: port.id });
  }
  return { upstream, inputs };
}

function sliderSamples(node: ComposePlanNode): number[] {
  const { v = 0.3, min = 0, max = 1, step = 0.005 } = node.params ?? {};
  const rangeStep = Number(((max - min) / 100).toPrecision(2));
  const actualStep = step === 0.005 && rangeStep > 0 ? Math.min(step, rangeStep) : step;
  const current = Math.max(min, Math.min(max, v));
  return [current, ...controlProbeValues({ min, max, step: actualStep }, current)];
}

function assertPreservedSeries(result: PipelineResult, port: string, input: PortValue | undefined): void {
  if (input?.kind !== 'series') return;
  if (!result.frames[0]?.series?.some(({ values }) =>
    values.length === input.values.length && values.every((value, index) => value === input.values[index]))
    || result.data.value !== input.values.at(-1)) {
    throw new Error(`请在首帧保留 inputs.${port}.values 的完整原始序列（不得截断、补点或改值），并用末项作为 data.value。`);
  }
}

function linkedOutputSignature(result: PipelineResult): string {
  const { value, outputs } = result.data;
  return JSON.stringify([value, outputs, result.frames.map(
    ({ title: _title, summary: _summary, series, ...frame }) => [frame, series?.map((line) => line.values)],
  )]);
}

export async function verifyForgedNode(
  node: ComposePlanNode,
  payload: AiRuleBlockPayload,
  linkedPorts: readonly string[],
  options: { run?: RuleCheckRunner; sourcePlan?: AiComposePlan } = {},
): Promise<string> {
  const params = { ...defaultAiRuleParams(payload), ...node.params };
  const text = node.text ?? payload.defaultText ?? '';
  const linked = (payload.inputs ?? []).filter((port) => linkedPorts.includes(port.id));
  const missingPort = linkedPorts.find((port) => !linked.some(({ id }) => id === port));
  if (missingPort) return `实际连线接入不存在的端口 ${node.ref}.${missingPort}，请修正编排连线。`;
  const variants = new Map<string, readonly PortValue[]>();
  for (const port of linked) {
    const wire = options.sourcePlan?.wires.find((item) => item.to === node.ref && item.toPort === port.id);
    const source = options.sourcePlan?.add_nodes.find((item) => item.ref === wire?.from);
    if (source?.type === 'slider' && (wire?.fromPort !== 'out' || (port.kind && port.kind !== 'scalar'))) {
      return `滑杆连线 ${wire?.from}.${wire?.fromPort} → ${node.ref}.${port.id} 无法传递标量，请修正编排连线。`;
    }
    const samples: PortValue[] | null = port.kind === 'series' && port.id === node.rule_spec?.preserve_series_input
      ? [
        { kind: 'series', title: port.label, values: [0.5, 0.25, 0.375], labels: ['0', '1', '2'] },
        { kind: 'series', title: port.label, values: [0.5, 0.125, 0.25, 0.5, 0.25], labels: ['0', '1', '2', '3', '4'] },
      ]
      : port.kind === 'scalar' && source?.type === 'slider'
      ? sliderSamples(source).map((v) => ({ kind: 'scalar', v }))
      : port.kind === 'scalar' && payload.controls.find(({ key }) => key === port.id)?.options?.length
      ? payload.controls.find(({ key }) => key === port.id)!.options!.map(({ value }) => ({ kind: 'scalar', v: value }))
      : upstreamProbeSamples(port);
    if (samples?.length) variants.set(port.id, samples);
  }
  const standalone = await verifyAiRulePayload(payload, params, text, [], {}, {
    checkOutputs: true, requirePresets: true, ...(options.run ? { run: options.run } : {}),
  });
  if (standalone) return standalone;
  if (!variants.size) return '';
  const run = options.run ?? runRuleInSandbox;
  const signature = async (portId: string | null, variant: number): Promise<string> => {
    const { upstream, inputs } = buildUpstream(linked, variants, (id) => (id === portId ? variant : 0));
    const { result } = await run(payload.code, { text, params, upstream, inputs }, { strictFinite: true });
    const seriesPort = node.rule_spec?.preserve_series_input;
    if (seriesPort) assertPreservedSeries(result, seriesPort, variants.get(seriesPort)?.[portId === seriesPort ? variant : 0]);
    return linkedOutputSignature(result);
  };
  try {
    const baseline = await signature(null, 0);
    for (const [portId, samples] of variants) {
      if (samples.length < 2) continue;
      let changed = false;
      for (let i = 1; i < samples.length; i += 1) {
        if (await signature(portId, i) !== baseline) { changed = true; break; }
      }
      if (!changed) {
        const label = payload.inputs?.find((item) => item.id === portId)?.label ?? portId;
        return `输入端口「${label}」接入不同上游数据（${samples.map((value) => value.kind === 'scalar' ? value.v : value.kind).join('、')}）后输出完全不变，请在 code 中真实使用 inputs.${portId}`;
      }
    }
  } catch (cause) {
    return errorMessage(cause);
  }
  return '';
}

export async function checkConnectedRules(
  plan: AiComposePlan, states: Readonly<Record<string, ForgeNodeState>>, run: RuleCheckRunner = runRuleInSandbox, signal?: AbortSignal,
): Promise<Map<string, string>> {
  const rules = new Map(plan.add_nodes.filter((node) => node.rule_spec).map((node) => [node.ref, node]));
  const sliders = new Map(plan.add_nodes.filter((node) => node.type === 'slider').map((node) => [node.ref, node]));
  const edges = plan.wires.filter(({ from, to }) => rules.has(from) && rules.has(to));
  const faults = new Map<string, string>();
  if (!edges.length) return faults;
  const incoming = new Map([...rules.keys()].map((ref) => [ref, plan.wires.filter((wire) => wire.to === ref)]));
  const observed = new Map<typeof edges[number], { input: unknown; result: string; changed: boolean; samples?: string }>();
  const describe = (value: PortValue): string =>
    value.kind === 'scalar' ? String(value.v) : value.kind === 'series'
      ? `[${value.values.slice(0, 6).join(', ')}${value.values.length > 6 ? ', …' : ''}]`
      : value.kind;

  async function simulate(sliderRef?: string, sliderValue?: number, controlRef?: string, controlKey?: string) {
    type Computed = { result: PipelineResult; outputs: Record<string, PortValue> };
    const cache = new Map<string, Promise<Computed | undefined>>();
    async function evaluate(ref: string, ancestors = new Set<string>()): Promise<Computed | undefined> {
      if (ancestors.has(ref)) return;
      const saved = cache.get(ref);
      if (saved) return saved;
      const state = states[ref], node = rules.get(ref), payload = state?.payload;
      if (!node || state?.status !== 'ready' || !payload || faults.has(ref)) return;
      const path = new Set([...ancestors, ref]);
      const computation = (async (): Promise<Computed | undefined> => {
        const values: Record<string, PortValue> = {};
        for (const wire of incoming.get(ref) ?? []) {
          let value: PortValue | undefined;
          const slider = sliders.get(wire.from);
          if (slider && wire.fromPort === 'out') {
            value = { kind: 'scalar', v: wire.from === sliderRef ? sliderValue! : sliderSamples(slider)[0]! };
          } else if (rules.has(wire.from)) {
            const source = await evaluate(wire.from, path);
            if (!source) return;
            value = source.outputs[wire.fromPort];
            if (!value) {
              faults.set(wire.from, `实际连线 ${wire.from}.${wire.fromPort} → ${ref}.${wire.toPort}：上游没有产生该端口数据。`);
              return;
            }
          } else {
            return;
          }
          const input = payload.inputs?.find(({ id }) => id === wire.toPort);
          if (!input || (input.kind && input.kind !== value.kind)) {
            faults.set(ref, `实际连线 ${wire.from}.${wire.fromPort} → ${ref}.${wire.toPort}：下游端口不存在或不接受 ${value.kind}。`);
            return;
          }
          values[wire.toPort] = value;
        }
        signal?.throwIfAborted();
        try {
          const params = { ...defaultAiRuleParams(payload), ...node.params };
          if (ref === controlRef && controlKey) params[controlKey] = sliderValue!;
          const { result } = await run(payload.code, {
            text: node.text ?? payload.defaultText ?? '', params, ...ruleNamedInputs(values, payload),
          }, { strictFinite: true });
          assertFrameQuality(payload, result);
          const seriesPort = node.rule_spec?.preserve_series_input;
          if (seriesPort) assertPreservedSeries(result, seriesPort, values[seriesPort]);
          return { result, outputs: {
            [payload.namedOut ? RULE_FRAMES_PORT : 'out']: {
              kind: 'customFrames', title: payload.title, result, controls: payload.controls,
            },
            ...ruleAuxiliaryOutputs(result, payload.title, payload.outputs, payload.controls, undefined, payload.namedOut),
          } };
        } catch (cause) {
          signal?.throwIfAborted();
          const evidence = Object.entries(values).map(([port, value]) => `${port}=${describe(value)}`).join('，');
          faults.set(ref, `实际连线试跑失败（${evidence}）：${errorMessage(cause)}`);
          return;
        }
      })();
      cache.set(ref, computation);
      return computation;
    }
    for (const edge of edges) {
      const source = await evaluate(edge.from);
      const target = await evaluate(edge.to);
      const input = source?.outputs[edge.fromPort];
      if (!input || !target) continue;
      const serialized = serializeUpstreamValue(input);
      const inputSignature = JSON.stringify(serialized);
      const resultSignature = linkedOutputSignature(target.result);
      const baseline = observed.get(edge);
      if (!baseline) {
        observed.set(edge, { input: inputSignature, result: resultSignature, changed: false, samples: describe(input) });
      } else if (baseline.input !== inputSignature && !baseline.changed) {
        if (baseline.result !== resultSignature) baseline.changed = true;
        else baseline.samples = `${baseline.samples} → ${describe(input)}`;
      }
    }
  }

  await simulate();
  const upstreamRefs = new Set(edges.map(({ from }) => from));
  for (const ref of upstreamRefs) {
    for (const wire of incoming.get(ref) ?? []) upstreamRefs.add(wire.from);
  }
  for (const ref of upstreamRefs) {
    const slider = sliders.get(ref);
    if (slider) {
      for (const value of sliderSamples(slider).slice(1)) await simulate(ref, value);
    } else {
      const controls = states[ref]?.payload?.controls ?? [];
      const node = rules.get(ref);
      if (!node) continue;
      for (const control of controls) {
        if (incoming.get(ref)?.some((wire) => wire.toPort === control.key)) continue;
        for (const value of controlProbeValues(control, node.params?.[control.key] ?? control.value).slice(0, 2)) {
          await simulate(undefined, value, ref, control.key);
        }
      }
    }
  }
  for (const [edge, probe] of observed) {
    if (probe.changed || !probe.samples?.includes(' → ') || faults.has(edge.to)) continue;
    const label = rules.get(edge.to)?.rule_spec?.inputs.find(({ id }) => id === edge.toPort)?.label ?? edge.toPort;
    faults.set(edge.to, `实际连线 ${edge.from}.${edge.fromPort} → ${edge.to}.${edge.toPort}：输入「${label}」收到 ${probe.samples}，下游数值和图表输出没有变化。`);
  }
  return faults;
}

export async function forgeComposeRuleNodes(plan: AiComposePlan, options: ForgeOptions = {}) {
  const nodes = plan.add_nodes.filter((node) => node.type === 'aiRuleBlock' && node.rule_spec);
  const sourcePlan = { ...plan, add_nodes: [...plan.add_nodes, ...(options.existingSliders ?? [])] };
  const states: Record<string, ForgeNodeState> = Object.assign(Object.create(null), options.previous);
  const startingAttempts = new Map(nodes.map(({ ref }) => [ref, states[ref]?.attempts ?? 0]));
  const publish = () => options.onProgress?.({ ...states });
  for (const node of nodes) {
    states[node.ref] ??= { ref: node.ref, title: node.rule_spec!.title, status: 'pending', attempts: 0 };
  }
  publish();

  const generate: GenerateRule = options.generate ?? (async (input, signal) => {
    const module = await import('@/api/workshopAi');
    return module.generateAiRuleBlock(input, signal);
  });
  const forgeNode = async (node: ComposePlanNode) => {
    const spec = node.rule_spec!;
    const saved = states[node.ref];
    const priorSpec = options.previousPlan?.add_nodes
      .find((item) => item.ref === node.ref && item.rule_spec)?.rule_spec;
    if (saved?.status === 'ready' && saved.payload && priorSpec
      && JSON.stringify(priorSpec) === JSON.stringify(spec)) {
      states[node.ref] = { ...saved, title: saved.title || spec.title };
      publish();
      return;
    }
    const { prompt, title, summary, preserve_series_input: _preserveSeriesInput, ...port_contract } = spec;
    const incoming = plan.wires.filter((wire) => wire.to === node.ref);
    const upstream_hints = incoming.slice(0, 8).map((wire) => {
      const source = plan.add_nodes.find((item) => item.ref === wire.from);
      const existing = options.existingNodes?.find((item) => item.id === wire.from);
      const kind = spec.inputs.find((port) => port.id === wire.toPort)?.kind ?? '通用数据';
      return `输入 ${wire.toPort} (${kind}) 来自「${source?.label ?? existing?.title ?? source?.type ?? wire.from}」的 ${wire.fromPort}`;
    });
    let payload = states[node.ref]?.payload;
    let error = states[node.ref]?.error ?? '';
    const used = states[node.ref]!.attempts - startingAttempts.get(node.ref)!;
    for (let attempt = used; attempt < 3; attempt += 1) {
      options.signal?.throwIfAborted();
      const attempts = states[node.ref]!.attempts + 1;
      states[node.ref] = { ref: node.ref, title, status: 'forging', attempts, payload };
      publish();
      try {
        const generated = await generate({
          prompt: `${title}：${prompt}${summary ? `。 ${summary}` : ''}`,
          upstream_hints, port_contract, current_payload: payload, last_error: error || undefined,
          retry_attempt: attempt,
        }, options.signal);
        options.signal?.throwIfAborted();
        payload = withForgeContract(generated, spec);
        states[node.ref] = { ref: node.ref, title, status: 'verifying', attempts, payload };
        publish();
        const failure = await verifyForgedNode(node, payload, incoming.map((wire) => wire.toPort), {
          run: options.run, sourcePlan,
        });
        options.signal?.throwIfAborted();
        if (failure) throw new Error(failure);
        states[node.ref] = { ref: node.ref, title, status: 'ready', attempts, payload };
        publish();
        return;
      } catch (cause) {
        options.signal?.throwIfAborted();
        error = errorMessage(cause);
      }
    }
    states[node.ref] = { ...states[node.ref]!, status: 'error', payload, error };
    publish();
  };
  const pending = options.onlyRef ? nodes.filter((node) => node.ref === options.onlyRef) : nodes;
  for (let index = 0; index < pending.length; index += 2) {
    await Promise.all(pending.slice(index, index + 2).map(forgeNode));
  }
  for (;;) {
    options.signal?.throwIfAborted();
    const failures = await checkConnectedRules(sourcePlan, states, options.run ?? runRuleInSandbox, options.signal);
    const retry = nodes.filter(({ ref }) => failures.has(ref)
      && (!options.onlyRef || ref === options.onlyRef)
      && states[ref]!.attempts - startingAttempts.get(ref)! < 3);
    for (const [ref, error] of failures) states[ref] = { ...states[ref]!, status: 'error', error };
    if (failures.size) publish();
    if (!retry.length) break;
    for (let index = 0; index < retry.length; index += 2) {
      await Promise.all(retry.slice(index, index + 2).map(forgeNode));
    }
  }

  const forgedPayloads = new Map<string, AiRuleBlockPayload>();
  for (const state of Object.values(states)) {
    if (state.status === 'ready' && state.payload) forgedPayloads.set(state.ref, state.payload);
  }
  return { forgedPayloads, states };
}
