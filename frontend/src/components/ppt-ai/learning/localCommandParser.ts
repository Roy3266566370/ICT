/**
 * localCommandParser.ts —— 零延迟前端本地实验指令解析器。
 *
 * 在不调用大模型的前提下，对常见明确指令（重置、播放、暂停、跳到 N%、
 * 切换预设、把某参数调到最大/最小/N、增大/减小一点、翻倍/减半、加减数值、聚焦高亮）
 * 进行模糊匹配与即时解析；若同时包含讲解诉求，则标记 needsExplanation=true，
 * 让前端立刻执行动画后再交由后端流式解释“现在发生了什么”。
 */

import type {
  PageExperimentAction,
  PageExperimentParam,
  PageExperimentPreset,
  PageExperimentState,
  RejectedExperimentAction,
} from './pageExperimentBridge';

export interface LocalCommandMatch {
  actions: PageExperimentAction[];
  /** 是否仍需调用后端流式讲解（例如“把角度调到 45° 并解释为什么”） */
  needsExplanation: boolean;
  /** 纯本地执行时的简明中文回复 */
  localReply?: string;
  /** 明确识别为指令但参数/预设未命中时的即时失败提示 */
  rejected?: RejectedExperimentAction[];
}

const EXPLAIN_INTENT_RE =
  /(为什么|为啥|为何|怎么理解|什么意思|原理|解释|说明|讲解|分析|区别|规律|发生什么|有什么变化|会怎样|怎么变|顺便说|告诉我|？|\?)/;

const COMPARE_INTENT_RE = /(对比|比较两|先后看|A\/B|两种情况)/i;

/** 常见中英文理科/AI 参数同义别名组（全小写匹配） */
const PARAM_ALIAS_GROUPS: string[][] = [
  ['angle', 'theta', 'θ', 'deg', '角度', '发射角', '倾角', '夹角', '摆角', '仰角', '入射角'],
  ['v0', 'v', 'vel', 'velocity', 'speed', '速度', '初速度', '初速', '速率'],
  ['c', 'damping', 'damp', 'gamma', 'γ', 'zeta', 'ζ', '阻尼', '阻尼比', '阻尼系数', '摩擦'],
  ['k', 'stiffness', 'spring', '刚度', '劲度', '弹性系数', '倔强系数'],
  ['m', 'mass', '质量', '重量'],
  ['f', 'freq', 'frequency', 'omega', 'ω', 'w', '频率', '角频率', '圆频率', '驱动频率'],
  ['a', 'amp', 'amplitude', '振幅', '幅度', '幅值'],
  ['phi', 'φ', 'phase', '相位', '初相'],
  ['t', 'temp', 'temperature', 'tau', 'τ', '温度'],
  ['lr', 'eta', 'η', 'learning_rate', '学习率', '步长'],
  ['n', 'order', 'harmonics', '阶数', '谐波', '谐波阶数', '次数', '样本数', '层数'],
  ['r', 'radius', '半径'],
  ['g', 'gravity', '重力', '重力加速度'],
  ['l', 'length', '长度', '摆长'],
  ['p', 'prob', 'probability', 'dropout', '概率', '丢弃率'],
  ['lambda', 'λ', 'wavelength', '波长', '正则', '正则化'],
  ['x', 'x0', '位置', '横坐标', '位移'],
  ['y', 'y0', '高度', '纵坐标'],
];

function normalizeToken(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[「」『』"'`（）()【】\[\]\s_·\-]/g, '');
}

function aliasesForParam(param: PageExperimentParam): string[] {
  const out = new Set<string>();
  const keyNorm = normalizeToken(param.key);
  const labelNorm = normalizeToken(param.label);
  if (keyNorm) out.add(keyNorm);
  if (labelNorm) out.add(labelNorm);
  // 去掉 label 里的英文字母后缀或中文前缀，例如 "初速度 v0" -> "初速度", "v0"
  const parts = param.label
    .split(/[\s()（）/:：\-]+/)
    .map((part) => normalizeToken(part))
    .filter(Boolean);
  for (const part of parts) out.add(part);

  for (const group of PARAM_ALIAS_GROUPS) {
    const groupNorm = group.map(normalizeToken);
    if (groupNorm.some((item) => out.has(item) || (labelNorm.length >= 2 && labelNorm.includes(item)))) {
      for (const alias of groupNorm) out.add(alias);
    }
  }
  return Array.from(out);
}

interface MatchedParam {
  exp: PageExperimentState;
  param: PageExperimentParam;
  score: number;
}

function findMatchingParam(
  queryName: string,
  experiments: PageExperimentState[],
): MatchedParam | null {
  const qNorm = normalizeToken(queryName);
  if (!qNorm) return null;

  let best: MatchedParam | null = null;
  for (const exp of experiments) {
    for (const param of exp.params) {
      const aliases = aliasesForParam(param);
      let score = 0;
      const keyNorm = normalizeToken(param.key);
      const labelNorm = normalizeToken(param.label);
      if (qNorm === keyNorm || qNorm === labelNorm) {
        score = 100;
      } else if (aliases.includes(qNorm)) {
        score = 88;
      } else if (
        labelNorm.length >= 2 &&
        (labelNorm.includes(qNorm) || (qNorm.length >= 2 && qNorm.includes(labelNorm)))
      ) {
        score = 72;
      } else if (
        qNorm.length >= 2 &&
        aliases.some((alias) => alias.length >= 2 && (alias.includes(qNorm) || qNorm.includes(alias)))
      ) {
        score = 60;
      }
      if (score > 0 && (!best || score > best.score)) {
        best = { exp, param, score };
      }
    }
  }
  return best;
}

function findSingleDefaultParam(experiments: PageExperimentState[]): MatchedParam | null {
  const all: MatchedParam[] = [];
  for (const exp of experiments) {
    for (const param of exp.params) {
      all.push({ exp, param, score: 50 });
    }
  }
  return all.length === 1 ? (all[0] ?? null) : null;
}

function findMatchingPreset(
  queryName: string,
  experiments: PageExperimentState[],
): { exp: PageExperimentState; preset: PageExperimentPreset; score: number } | null {
  const qNorm = normalizeToken(queryName);
  if (!qNorm) return null;
  let best: { exp: PageExperimentState; preset: PageExperimentPreset; score: number } | null = null;
  for (const exp of experiments) {
    for (const preset of exp.presets) {
      const idNorm = normalizeToken(preset.id);
      const labelNorm = normalizeToken(preset.label);
      let score = 0;
      if (qNorm === idNorm || qNorm === labelNorm) score = 100;
      else if (labelNorm.includes(qNorm) || (qNorm.length >= 2 && qNorm.includes(labelNorm))) score = 78;
      if (score > 0 && (!best || score > best.score)) {
        best = { exp, preset, score };
      }
    }
  }
  return best;
}

function listAvailableParams(experiments: PageExperimentState[]): string[] {
  const out: string[] = [];
  for (const exp of experiments) {
    for (const p of exp.params) {
      out.push(p.label && p.label !== p.key ? `${p.label} (${p.key})` : p.key);
    }
  }
  return out;
}

function listAvailablePresets(experiments: PageExperimentState[]): string[] {
  const out: string[] = [];
  for (const exp of experiments) {
    for (const pr of exp.presets) {
      out.push(pr.label);
    }
  }
  return out;
}

function defaultStepDelta(param: PageExperimentParam, direction: 1 | -1): number {
  const hasRange =
    typeof param.min === 'number' &&
    typeof param.max === 'number' &&
    Number.isFinite(param.min) &&
    Number.isFinite(param.max) &&
    param.max > param.min;
  if (hasRange) {
    const span = (param.max as number) - (param.min as number);
    let step = span * 0.15;
    if (typeof param.step === 'number' && Number.isFinite(param.step) && param.step > 0) {
      step = Math.max(param.step, Math.round(step / param.step) * param.step);
    }
    return Number((direction * step).toFixed(4));
  }
  const baseStep = typeof param.step === 'number' && param.step > 0 ? param.step * 2 : 1;
  return Number((direction * baseStep).toFixed(4));
}

function cleanTargetPhrase(raw: string): string {
  return raw
    .replace(/^(?:请|帮我|麻烦|把|将|给|让|试着把|能不能把|可以帮我把|这个实验的|本页实验的|实验里的)+/g, '')
    .replace(/(?:的值|参数|数值|大小|程度)$/g, '')
    .trim();
}

/** 尝试在前端零延迟解析用户的实验调节指令；未命中时返回 null 交由模型处理。 */
export function parseLocalExperimentCommand(
  rawInput: string,
  experiments: PageExperimentState[],
): LocalCommandMatch | null {
  const text = rawInput.trim();
  if (!text || experiments.length === 0) return null;

  // 多方案对比或较长复合句交给后端模型规划
  if (COMPARE_INTENT_RE.test(text) || text.length > 72) return null;

  const firstExp = experiments[0];
  if (!firstExp) return null;

  const needsExplanation = EXPLAIN_INTENT_RE.test(text);
  // 去掉后半句的讲解请求，仅解析前面的动作子句
  const commandClause = (
    text.split(/(?:[，,；;。]|并(?:且)?(?:解释|说明|讲|分析|告诉)|然后(?:解释|说明|讲)|看看(?:会|发生))/)[0] ?? ''
  ).trim();
  if (!commandClause) return null;

  const timelineExps = experiments.filter((exp) => exp.has_timeline);

  // 1. 重置 / 恢复默认
  if (/^(?:请|帮我|麻烦)?(?:重置|复位|还原|恢复默认|恢复初始|reset)(?:一下|实验|参数|所有参数|演示)?[！!。.]?$/i.test(commandClause)) {
    return {
      actions: experiments.map((exp) => ({
        node_id: exp.node_id,
        type: 'reset',
        summary: '重置为默认状态',
      })),
      needsExplanation,
      localReply: '已将本页实验重置为默认初始状态。',
    };
  }

  // 2. 播放 / 暂停
  if (/^(?:请|帮我)?(?:开始|继续)?(?:播放|运行|开播|演示动画|play)(?:一下|动画|演示)?[！!。.]?$/i.test(commandClause)) {
    if (timelineExps.length === 0) {
      return {
        actions: [],
        needsExplanation: false,
        rejected: [
          {
            node_id: firstExp.node_id,
            type: 'play',
            reason: '当前页的实验不包含时间轴，无法执行播放操作。',
          },
        ],
      };
    }
    return {
      actions: timelineExps.map((exp) => ({
        node_id: exp.node_id,
        type: 'play',
        summary: '开始播放演示',
      })),
      needsExplanation,
      localReply: '已开始播放本页实验演示。',
    };
  }

  if (/^(?:请|帮我)?(?:暂停|停止播放|停一下|pause)(?:一下|动画|演示)?[！!。.]?$/i.test(commandClause)) {
    if (timelineExps.length === 0) {
      return {
        actions: [],
        needsExplanation: false,
        rejected: [
          {
            node_id: firstExp.node_id,
            type: 'pause',
            reason: '当前页的实验不包含时间轴，无法执行暂停操作。',
          },
        ],
      };
    }
    return {
      actions: timelineExps.map((exp) => ({
        node_id: exp.node_id,
        type: 'pause',
        summary: '暂停演示',
      })),
      needsExplanation,
      localReply: '已暂停本页实验演示。',
    };
  }

  // 3. 时间轴进度跳转（跳到 50% / 进度调到 0.7）
  const timeMatch = commandClause.match(
    /(?:时间轴|进度|动画|演示|跳到|跳转到|调到|拉到)\s*(?:调到|设为|设成|到|为)?\s*(\d+(?:\.\d+)?)\s*(%|％)?/,
  );
  if (timeMatch && (timeMatch[2] || /(?:时间轴|进度|跳到|跳转到)/.test(commandClause))) {
    const rawNum = Number(timeMatch[1]);
    if (Number.isFinite(rawNum)) {
      const normalized = timeMatch[2] ? rawNum / 100 : rawNum > 1 && rawNum <= 100 ? rawNum / 100 : rawNum;
      const clampedT = Math.max(0, Math.min(1, Number(normalized.toFixed(4))));
      if (timelineExps.length === 0) {
        return {
          actions: [],
          needsExplanation: false,
          rejected: [
            {
              node_id: firstExp.node_id,
              type: 'set_time',
              reason: '当前页实验没有可调节的时间轴。',
            },
          ],
        };
      }
      return {
        actions: timelineExps.map((exp) => ({
          node_id: exp.node_id,
          type: 'set_time',
          t: clampedT,
          summary: `时间轴跳至 ${Math.round(clampedT * 100)}%`,
        })),
        needsExplanation,
        localReply: `已将实验时间轴调至 ${Math.round(clampedT * 100)}%。`,
      };
    }
  }

  // 4. 切换预设
  const presetMatch = commandClause.match(
    /^(?:请|帮我|麻烦)?(?:切换到|切到|切换成|换成|使用|应用|选|选择|打开)\s*(?:预设|情景预设|工况)?\s*[「「"'“]?([^」」"'”]+?)[」」"'”]?\s*(?:预设|工况)?$/,
  );
  if (presetMatch) {
    const query = (presetMatch[1] ?? '').trim();
    const hit = findMatchingPreset(query, experiments);
    if (hit) {
      return {
        actions: [
          {
            node_id: hit.exp.node_id,
            type: 'apply_preset',
            preset_id: hit.preset.id,
            summary: `切换至预设「${hit.preset.label}」`,
          },
        ],
        needsExplanation,
        localReply: `已切换到预设「${hit.preset.label}」。`,
      };
    }
    if (/预设/.test(commandClause)) {
      const avail = listAvailablePresets(experiments);
      return {
        actions: [],
        needsExplanation: false,
        rejected: [
          {
            node_id: firstExp.node_id,
            type: 'apply_preset',
            reason: avail.length
              ? `未找到预设「${query}」，可用的有：${avail.join('、')}`
              : '当前页实验暂无预设可切换。',
            available: avail,
          },
        ],
      };
    }
  }

  // 5. 高亮聚焦某个参数或元素
  const focusMatch = commandClause.match(/^(?:请|帮我)?(?:高亮|聚焦|标出|定位|focus)\s*([^\s，。]+)$/i);
  if (focusMatch) {
    const query = cleanTargetPhrase(focusMatch[1] ?? '');
    const hit = findMatchingParam(query, experiments);
    const targetExp = hit?.exp ?? firstExp;
    return {
      actions: [
        {
          node_id: targetExp.node_id,
          type: 'focus',
          focus_target: hit ? hit.param.key : query,
          summary: `高亮聚焦「${hit ? hit.param.label : query}」`,
        },
      ],
      needsExplanation,
      localReply: `已在实验区高亮标注「${hit ? hit.param.label : query}」。`,
    };
  }

  // 6. 调到最大 / 最小 / 中间
  const extremeMatch = commandClause.match(
    /^(?:请|帮我|麻烦)?(?:把|将)?\s*([^调设拉改]{0,20}?)\s*(?:调到|调成|设为|拉到|拉成|拉|调|设)?\s*(最大|最大值|最高|拉满|满|上限|最小|最小值|最低|下限|中间|中值|一半)$/,
  );
  if (extremeMatch) {
    const rawName = cleanTargetPhrase(extremeMatch[1] ?? '');
    const modeWord = extremeMatch[2] ?? '';
    const hit = rawName ? findMatchingParam(rawName, experiments) : findSingleDefaultParam(experiments);
    if (hit) {
      const { exp, param } = hit;
      const isMax = /(最大|最高|拉满|满|上限)/.test(modeWord);
      const isMin = /(最小|最低|下限)/.test(modeWord);
      let targetVal: number | undefined;
      if (isMax && typeof param.max === 'number') targetVal = param.max;
      else if (isMin && typeof param.min === 'number') targetVal = param.min;
      else if (typeof param.min === 'number' && typeof param.max === 'number') {
        targetVal = Number(((param.min + param.max) / 2).toFixed(4));
      }
      if (targetVal !== undefined) {
        return {
          actions: [
            {
              node_id: exp.node_id,
              type: 'set_params',
              params: { [param.key]: targetVal },
              summary: `${param.label} 调至 ${targetVal}${param.unit || ''}`,
            },
          ],
          needsExplanation,
          localReply: `已将「${param.label}」调至${isMax ? '最大值' : isMin ? '最小值' : '中间值'}（${targetVal}${param.unit || ''}）。`,
        };
      }
    } else if (rawName) {
      const avail = listAvailableParams(experiments);
      return {
        actions: [],
        needsExplanation: false,
        rejected: [
          {
            node_id: firstExp.node_id,
            type: 'set_params',
            reason: `未找到参数「${rawName}」${avail.length ? `，可用的有：${avail.join('、')}` : ''}`,
            available: avail,
          },
        ],
      };
    }
  }

  // 7. 绝对数值设置（把角度调到 45° / 阻尼设为 0.2 / v0 = 30）
  const setNumMatch =
    commandClause.match(
      /^(?:请|帮我|麻烦)?(?:把|将)?\s*([^调设改=＝]{0,20}?)\s*(?:调到|调成|设为|设成|改为|改成|调为|改成|=|＝)\s*(-?\d+(?:\.\d+)?)\s*(°|度|rad|Hz|m\/s|s|%|％)?$/i,
    );
  if (setNumMatch) {
    const rawName = cleanTargetPhrase(setNumMatch[1] ?? '');
    const targetVal = Number(setNumMatch[2]);
    if (Number.isFinite(targetVal)) {
      const hit = rawName ? findMatchingParam(rawName, experiments) : findSingleDefaultParam(experiments);
      if (hit) {
        const { exp, param } = hit;
        return {
          actions: [
            {
              node_id: exp.node_id,
              type: 'set_params',
              params: { [param.key]: targetVal },
              summary: `${param.label} 设为 ${targetVal}${param.unit || ''}`,
            },
          ],
          needsExplanation,
          localReply: `已将「${param.label}」调整为 ${targetVal}${param.unit || ''}。`,
        };
      }
      if (rawName) {
        const avail = listAvailableParams(experiments);
        return {
          actions: [],
          needsExplanation: false,
          rejected: [
            {
              node_id: firstExp.node_id,
              type: 'set_params',
              reason: `未找到参数「${rawName}」${avail.length ? `，可用的有：${avail.join('、')}` : ''}`,
              available: avail,
            },
          ],
        };
      }
    }
  }

  // 8. 倍数调节（翻倍 / 减半 / 乘以 2 / 除以 2）
  const scaleMatch = commandClause.match(
    /^(?:请|帮我|麻烦)?(?:把|将)?\s*([^翻减乘除]{0,20}?)\s*(?:(翻倍|加倍|扩大一倍)|(减半|缩小一半|折半)|(乘以|乘|扩大到)\s*(\d+(?:\.\d+)?)\s*倍?|(除以|缩小到)\s*(\d+(?:\.\d+)?)\s*倍?)$/,
  );
  if (scaleMatch) {
    const rawName = cleanTargetPhrase(scaleMatch[1] ?? '');
    let factor: number | null = null;
    if (scaleMatch[2]) factor = 2;
    else if (scaleMatch[3]) factor = 0.5;
    else if (scaleMatch[4] && scaleMatch[5]) factor = Number(scaleMatch[5]);
    else if (scaleMatch[6] && scaleMatch[7] && Number(scaleMatch[7]) !== 0) factor = 1 / Number(scaleMatch[7]);

    if (factor !== null && Number.isFinite(factor) && factor > 0) {
      const hit = rawName ? findMatchingParam(rawName, experiments) : findSingleDefaultParam(experiments);
      if (hit) {
        return {
          actions: [
            {
              node_id: hit.exp.node_id,
              type: 'adjust_params',
              scales: { [hit.param.key]: factor },
              summary: `${hit.param.label} × ${Number(factor.toFixed(3))}`,
            },
          ],
          needsExplanation,
          localReply: `已按 ${Number(factor.toFixed(3))} 倍调整「${hit.param.label}」。`,
        };
      }
    }
  }

  // 9. 相对增减（增大一点 / 减小一点 / 加 10 / 减 5）
  const deltaNumMatch = commandClause.match(
    /^(?:请|帮我|麻烦)?(?:把|将)?\s*([^增减加调]{0,20}?)\s*(增加|增大|加上|加|调大|提高|减小|减少|减去|减|调小|降低)\s*(?:(\d+(?:\.\d+)?)\s*(?:°|度|rad|Hz|m\/s|s)?|(一点|一些|少许|稍微)?)?$/,
  );
  if (deltaNumMatch) {
    const rawName = cleanTargetPhrase(deltaNumMatch[1] ?? '');
    const verb = deltaNumMatch[2] ?? '';
    const explicitNum = deltaNumMatch[3] ? Number(deltaNumMatch[3]) : null;
    const isInc = /(增加|增大|加上|加|调大|提高)/.test(verb);
    const hit = rawName ? findMatchingParam(rawName, experiments) : findSingleDefaultParam(experiments);
    if (hit) {
      const delta =
        explicitNum !== null && Number.isFinite(explicitNum)
          ? (isInc ? explicitNum : -explicitNum)
          : defaultStepDelta(hit.param, isInc ? 1 : -1);
      return {
        actions: [
          {
            node_id: hit.exp.node_id,
            type: 'adjust_params',
            deltas: { [hit.param.key]: delta },
            summary: `${hit.param.label} ${delta >= 0 ? '+' : ''}${delta}${hit.param.unit || ''}`,
          },
        ],
        needsExplanation,
        localReply: `已将「${hit.param.label}」${isInc ? '增大' : '减小'} ${Math.abs(delta)}${hit.param.unit || ''}。`,
      };
    }
    if (rawName && explicitNum !== null) {
      const avail = listAvailableParams(experiments);
      return {
        actions: [],
        needsExplanation: false,
        rejected: [
          {
            node_id: firstExp.node_id,
            type: 'adjust_params',
            reason: `未找到参数「${rawName}」${avail.length ? `，可用的有：${avail.join('、')}` : ''}`,
            available: avail,
          },
        ],
      };
    }
  }

  return null;
}
