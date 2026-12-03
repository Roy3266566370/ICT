import { verifyAiRulePayload, type RuleCheckRunner } from './aiRuleVerify.ts';
import type { AiComposePlan, ComposeExistingNode, ComposePlanNode } from './aiCompose.ts';
import { defaultAiRuleParams, type AiRuleBlockPayload, type AiRuleInputPort } from './aiRuleBlock.ts';
import { serializeUpstreamValue } from './aiRulePorts.ts';
import { runRuleInSandbox } from './ruleSandbox.ts';
import type { PortValue } from './types.ts';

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

export async function verifyForgedNode(
  node: ComposePlanNode,
  payload: AiRuleBlockPayload,
  linkedPorts: readonly string[],
  options: { run?: RuleCheckRunner } = {},
): Promise<string> {
  const params = { ...defaultAiRuleParams(payload), ...node.params };
  const text = node.text ?? payload.defaultText ?? '';
  const linked = (payload.inputs ?? []).filter((port) => linkedPorts.includes(port.id));
  const variants = new Map<string, [PortValue, PortValue]>();
  for (const port of linked) {
    const pair = upstreamProbeSamples(port);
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
    return JSON.stringify([result.data, result.frames]);
  };
  for (const portId of variants.keys()) {
    try {
      if (await signature(null, 0) === await signature(portId, 1)) {
        const label = payload.inputs?.find((item) => item.id === portId)?.label ?? portId;
        return `输入端口「${label}」接入两组不同上游数据后输出完全不变，请在 code 中真实使用 inputs.${portId}`;
      }
    } catch (cause) {
      return errorMessage(cause);
    }
  }
  return '';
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
    const { prompt, title, summary, ...port_contract } = spec;
    const incoming = plan.wires.filter((wire) => wire.to === node.ref);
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
          options.run ? { run: options.run } : {});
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
