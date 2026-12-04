import { assertFrameQuality, probeForControl, ruleOutputSignature, verifyAiRulePayload, type RuleCheckRunner } from './aiRuleVerify.ts';
import type { AiComposePlan, ComposeExistingNode, ComposePlanNode } from './aiCompose.ts';
import { defaultAiRuleParams, type AiRuleBlockPayload, type AiRuleInputPort } from './aiRuleBlock.ts';
import { serializeUpstreamValue } from './aiRulePorts.ts';
import { runRuleInSandbox } from './ruleSandbox.ts';
import type { PortValue, RuleControlSpec } from './types.ts';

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
    ...(spec.preferredView === 'panels' ? { preferredView: spec.preferredView } : {}),
    namedOut: spec.outputs.some((port) => port.id === 'out' && port.kind !== 'customFrames') };
}

/** 为一组上游端口构造两份明显不同的样本，用于验真积木是否真实消费上游数据。 */
export function upstreamProbeSamples(port: AiRuleInputPort, control?: RuleControlSpec): [PortValue, PortValue] | null {
  switch (port.kind) {
    case 'scalar': {
      if (!control) return [{ kind: 'scalar', v: 0.2 }, { kind: 'scalar', v: 0.8 }];
      const { min, max, step } = control;
      if (!control.options?.length && min !== undefined && max !== undefined && step && step > 0) {
        const last = Math.max(0, Math.floor((max - min) / step + 1e-9));
        if (last === 0) return null;
        const index = Math.max(0, Math.min(last, Math.round((control.value - min) / step)));
        const alternate = index === 0 ? last : 0;
        return [{ kind: 'scalar', v: min + index * step }, { kind: 'scalar', v: min + alternate * step }];
      }
      const alternate = probeForControl(control, control.value);
      return alternate === null ? null : [{ kind: 'scalar', v: control.value }, { kind: 'scalar', v: alternate }];
    }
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
  variants: ReadonlyMap<string, [PortValue, PortValue]>,
  variantOf: (portId: string) => 0 | 1,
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

/** 静态检测：已接线的标量端口是否在代码中被真正读取（inputs.<id> 或 params.<id>）。 */
export function findUnconsumedInput(payload: AiRuleBlockPayload, linkedPortIds: readonly string[]): string | null {
  const escaped = (id: string) => id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const id of linkedPortIds) {
    const port = payload.inputs?.find((item) => item.id === id);
    if (!port || port.kind !== 'scalar') continue;
    const readInput = new RegExp(`inputs\\s*(?:\\.\\s*${escaped(id)}\\b|\\[\\s*['"\\\`]${escaped(id)}['"\\\`]\\s*\\])`);
    const readParam = new RegExp(`params\\s*(?:\\.\\s*${escaped(id)}\\b|\\[\\s*['"\\\`]${escaped(id)}['"\\\`]\\s*\\])`);
    if (!readInput.test(payload.code) && !readParam.test(payload.code)) {
      return `输入端口「${port.label ?? id}」已接线，但代码从未读取 inputs.${id}（或 params.${id}），滑杆无法改变结果`;
    }
  }
  return null;
}

export async function verifyForgedNode(
  node: ComposePlanNode,
  payload: AiRuleBlockPayload,
  linkedPorts: readonly string[],
  options: { run?: RuleCheckRunner; sliderInputs?: ReadonlyMap<string, RuleControlSpec> } = {},
): Promise<string> {
  const params = { ...defaultAiRuleParams(payload), ...node.params };
  const text = node.text ?? payload.defaultText ?? '';
  const linked = (payload.inputs ?? []).filter((port) => linkedPorts.includes(port.id));
  const variants = new Map<string, [PortValue, PortValue]>();
  for (const port of linked) {
    const pair = upstreamProbeSamples(port, options.sliderInputs?.get(port.id)
      ?? payload.controls.find(control => control.key === port.id));
    if (pair) variants.set(port.id, pair);
  }
  const standalone = await verifyAiRulePayload(payload, params, text, [], {}, {
    checkOutputs: true, requirePresets: true, ...(options.run ? { run: options.run } : {}),
  });
  if (standalone) return standalone;
  if (!variants.size) return '';
  const run = options.run ?? runRuleInSandbox;
  const signature = async (portId: string | null, variant: 0 | 1): Promise<string> => {
    const { upstream, inputs } = buildUpstream(linked, variants, (id) => (id === portId ? variant : 0));
    const { result } = await run(payload.code, { text, params, upstream, inputs }, { strictFinite: true });
    if (payload.preferredView === 'panels') assertFrameQuality(payload, result);
    return ruleOutputSignature(payload, result);
  };
  for (const portId of variants.keys()) {
    try {
      if (await signature(null, 0) === await signature(portId, 1)) {
        const label = payload.inputs?.find((item) => item.id === portId)?.label ?? portId;
        // 静态字符串检查只作诊断提示：解构读取 / inputs?.id 等合法写法无法被正则识别，
        // 真正的硬门槛是上面两组不同上游样本的输出必须不同。
        const hint = findUnconsumedInput(payload, [portId]);
        return hint
          ? `输入端口「${label}」接入两组不同上游数据后输出完全不变：${hint}`
          : `输入端口「${label}」接入两组不同上游数据后输出完全不变，请在 code 中真实使用 inputs.${portId}`;
      }
    } catch (cause) {
      return errorMessage(cause);
    }
  }
  return '';
}

function sliderInputsOf(
  plan: AiComposePlan, node: ComposePlanNode, options: ForgeOptions,
): Map<string, RuleControlSpec> {
  const sliderInputs = new Map<string, RuleControlSpec>();
  for (const wire of plan.wires.filter((item) => item.to === node.ref)) {
    const source = plan.add_nodes.find((item) => item.ref === wire.from);
    const existing = options.existingNodes?.find((item) => item.id === wire.from);
    const sliderParams = source?.type === 'slider' ? (source.params ?? {}) : existing?.sliderParams;
    if (!sliderParams || wire.fromPort !== 'out') continue;
    const { v = 0.3, min = 0, max = 1, step = 0.005 } = sliderParams;
    sliderInputs.set(wire.toPort, {
      key: wire.toPort, label: source?.label ?? existing?.title ?? wire.toPort, value: v, min, max, step,
    });
  }
  return sliderInputs;
}

export async function forgeComposeRuleNodes(plan: AiComposePlan, options: ForgeOptions = {}) {
  const nodes = plan.add_nodes.filter((node) => node.type === 'aiRuleBlock' && node.rule_spec);
  const states: Record<string, ForgeNodeState> = Object.assign(Object.create(null), options.previous);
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
    // 已验收内核自带现成实现：跳过铸造模型，直接同款沙箱校验，命中即 ready。
    if (spec.payload) {
      const incomingPorts = plan.wires.filter((wire) => wire.to === node.ref).map((wire) => wire.toPort);
      states[node.ref] = { ref: node.ref, title: spec.title, status: 'verifying', attempts: 0, payload: spec.payload };
      publish();
      try {
        const failure = await verifyForgedNode(
          { ...node, params: node.params ?? {} }, spec.payload, incomingPorts,
          { run: options.run, sliderInputs: sliderInputsOf(plan, node, options) });
        options.signal?.throwIfAborted();
        if (failure) throw new Error(failure);
        states[node.ref] = { ref: node.ref, title: spec.title, status: 'ready', attempts: 0, payload: spec.payload };
        publish();
        return;
      } catch (cause) {
        options.signal?.throwIfAborted();
        // 内核校验失败时回落到正常铸造流程，保证可用性不劣于纯生成路径。
        states[node.ref] = { ref: node.ref, title: spec.title, status: 'pending', attempts: 0 };
        publish();
      }
    }
    const { prompt, title, summary, ...port_contract } = spec;
    const incoming = plan.wires.filter((wire) => wire.to === node.ref);
    const sliderInputs = sliderInputsOf(plan, node, options);
    const upstream_hints = incoming.slice(0, 8).map((wire) => {
      const source = plan.add_nodes.find((item) => item.ref === wire.from);
      const existing = options.existingNodes?.find((item) => item.id === wire.from);
      const kind = spec.inputs.find((port) => port.id === wire.toPort)?.kind ?? '通用数据';
      return `输入 ${wire.toPort} (${kind}) 来自「${source?.label ?? existing?.title ?? source?.type ?? wire.from}」的 ${wire.fromPort}`;
    });
    let payload = states[node.ref]?.payload;
    let error = states[node.ref]?.error ?? '';
    for (let attempt = 0; attempt < 3; attempt += 1) {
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
        const failure = await verifyForgedNode(node, payload, incoming.map((wire) => wire.toPort),
          { run: options.run, sliderInputs });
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

  const forgedPayloads = new Map<string, AiRuleBlockPayload>();
  for (const state of Object.values(states)) {
    if (state.status === 'ready' && state.payload) forgedPayloads.set(state.ref, state.payload);
  }
  return { forgedPayloads, states };
}
