import { errorMessage } from '@/api/client';
import { generateAiRuleBlock } from '@/api/workshopAi';
import { verifyAiRulePayload } from './AiRuleBlockNode.tsx';
import type { AiComposePlan, ComposeExistingNode, ComposePlanNode } from './aiCompose.ts';
import { defaultAiRuleParams, type AiRuleBlockPayload } from './aiRuleBlock.ts';
import { serializeUpstreamValue } from './aiRulePorts.ts';
import type { PortValue } from './types.ts';

export interface ForgeNodeState {
  ref: string;
  title: string;
  status: 'pending' | 'forging' | 'verifying' | 'ready' | 'error';
  payload?: AiRuleBlockPayload;
  error?: string;
  attempts: number;
}

interface ForgeOptions {
  signal?: AbortSignal;
  onProgress?: (states: Record<string, ForgeNodeState>) => void;
  existingNodes?: readonly ComposeExistingNode[];
  onlyRef?: string;
  previous?: Readonly<Record<string, ForgeNodeState>>;
}

export function withForgeContract(payload: AiRuleBlockPayload, spec: NonNullable<ComposePlanNode['rule_spec']>): AiRuleBlockPayload {
  return { ...payload, inputs: spec.inputs, outputs: spec.outputs,
    namedOut: spec.outputs.some((port) => port.id === 'out' && port.kind !== 'customFrames') };
}

export async function verifyForgedNode(node: ComposePlanNode, payload: AiRuleBlockPayload, linkedPorts: readonly string[]) {
  const params = { ...defaultAiRuleParams(payload), ...node.params };
  const inputs: Record<string, unknown> = Object.create(null);
  const upstream: Record<string, unknown>[] = [];
  for (const port of payload.inputs ?? []) {
    if (!linkedPorts.includes(port.id)) continue;
    let sample: PortValue | undefined;
    if (port.kind === 'scalar') sample = { kind: 'scalar', v: params[port.id] ?? 0.5 };
    if (port.kind === 'matrix2') sample = { kind: 'matrix2', a: 1, b: 0.5, c: 0, d: 2 };
    if (port.kind === 'series') sample = { kind: 'series', title: '样本', labels: ['1', '2'], values: [1, 2] };
    if (port.kind === 'function') sample = { kind: 'function', expression: 'x^2', a: 1, b: 0, c: 0 };
    const value = serializeUpstreamValue(sample);
    if (value) {
      inputs[port.id] = value;
      upstream.push({ ...value, port: port.id });
    }
  }
  const standalone = await verifyAiRulePayload(payload, params, node.text, [], {}, true);
  return standalone || (upstream.length ? verifyAiRulePayload(payload, params, node.text, upstream, inputs, true) : '');
}

export async function forgeComposeRuleNodes(plan: AiComposePlan, options: ForgeOptions = {}) {
  const nodes = plan.add_nodes.filter((node) => node.type === 'aiRuleBlock' && node.rule_spec).slice(0, 2);
  const states: Record<string, ForgeNodeState> = Object.assign(Object.create(null), options.previous);
  const publish = () => options.onProgress?.({ ...states });
  for (const node of nodes) {
    states[node.ref] ??= { ref: node.ref, title: node.rule_spec!.title, status: 'pending', attempts: 0 };
  }
  publish();

  await Promise.all(nodes.filter((node) => !options.onlyRef || node.ref === options.onlyRef).map(async (node) => {
    const spec = node.rule_spec!;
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
    for (let attempt = 0; attempt < 2; attempt += 1) {
      options.signal?.throwIfAborted();
      const attempts = states[node.ref]!.attempts + 1;
      states[node.ref] = { ref: node.ref, title, status: 'forging', attempts, payload };
      publish();
      try {
        const generated = await generateAiRuleBlock({
          prompt: `${title}：${prompt}${summary ? `。 ${summary}` : ''}`,
          upstream_hints, port_contract, current_payload: payload, last_error: error || undefined,
        }, options.signal);
        options.signal?.throwIfAborted();
        payload = withForgeContract(generated, spec);
        states[node.ref] = { ref: node.ref, title, status: 'verifying', attempts, payload };
        publish();
        const failure = await verifyForgedNode(node, payload, incoming.map((wire) => wire.toPort));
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
  }));

  const forgedPayloads = new Map<string, AiRuleBlockPayload>();
  for (const state of Object.values(states)) {
    if (state.status === 'ready' && state.payload) forgedPayloads.set(state.ref, state.payload);
  }
  return { forgedPayloads, states };
}
