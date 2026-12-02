import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseLocalExperimentCommand } from './localCommandParser.ts';
import {
  executePageExperimentActions,
  registerPageExperiment,
  type PageExperimentState,
} from './pageExperimentBridge.ts';

const sampleExperiments: PageExperimentState[] = [
  {
    node_id: 'demo_1',
    kind: 'demo',
    title: '斜抛运动实验',
    params: [
      { key: 'theta', label: '发射角 θ', value: 30, min: 0, max: 90, step: 1, unit: '°' },
      { key: 'v0', label: '初速度', value: 20, min: 5, max: 50, step: 1, unit: 'm/s' },
    ],
    presets: [
      { id: 'ideal', label: '理想无阻力' },
      { id: 'high_drag', label: '强空气阻力' },
    ],
    has_timeline: true,
    timeline_t: 0.2,
    playing: false,
  },
];

describe('localCommandParser 本地零延迟实验指令解析', () => {
  it('能解析绝对数值与中文别名，并区分纯指令与带讲解的复合句', () => {
    const pure = parseLocalExperimentCommand('把角度调到 45°', sampleExperiments);
    assert.ok(pure);
    assert.equal(pure.needsExplanation, false);
    assert.equal(pure.actions[0]?.node_id, 'demo_1');
    assert.equal(pure.actions[0]?.type, 'set_params');
    assert.deepEqual(pure.actions[0]?.params, { theta: 45 });

    const withExplain = parseLocalExperimentCommand('把角度调到 45°，并解释为什么射程最远？', sampleExperiments);
    assert.ok(withExplain);
    assert.equal(withExplain.needsExplanation, true);
    assert.deepEqual(withExplain.actions[0]?.params, { theta: 45 });
  });

  it('能解析重置、播放、暂停、时间轴百分比与预设切换', () => {
    assert.equal(parseLocalExperimentCommand('重置实验', sampleExperiments)?.actions[0]?.type, 'reset');
    assert.equal(parseLocalExperimentCommand('播放', sampleExperiments)?.actions[0]?.type, 'play');
    assert.equal(parseLocalExperimentCommand('暂停', sampleExperiments)?.actions[0]?.type, 'pause');

    const timeRes = parseLocalExperimentCommand('跳到 50%', sampleExperiments);
    assert.equal(timeRes?.actions[0]?.type, 'set_time');
    assert.equal(timeRes?.actions[0]?.t, 0.5);

    const presetRes = parseLocalExperimentCommand('切换到强空气阻力预设', sampleExperiments);
    assert.equal(presetRes?.actions[0]?.type, 'apply_preset');
    assert.equal(presetRes?.actions[0]?.preset_id, 'high_drag');
  });

  it('能解析调到最大/最小、相对增减与翻倍/减半', () => {
    const maxRes = parseLocalExperimentCommand('把初速度调到最大', sampleExperiments);
    assert.equal(maxRes?.actions[0]?.type, 'set_params');
    assert.deepEqual(maxRes?.actions[0]?.params, { v0: 50 });

    const incRes = parseLocalExperimentCommand('把初速度增大一点', sampleExperiments);
    assert.equal(incRes?.actions[0]?.type, 'adjust_params');
    assert.ok((incRes?.actions[0]?.deltas?.v0 ?? 0) > 0);

    const doubleRes = parseLocalExperimentCommand('把初速度翻倍', sampleExperiments);
    assert.equal(doubleRes?.actions[0]?.type, 'adjust_params');
    assert.deepEqual(doubleRes?.actions[0]?.scales, { v0: 2 });
  });

  it('未知参数时返回明确失败原因与可用参数列表', () => {
    const miss = parseLocalExperimentCommand('把阻尼系数调到 0.5', sampleExperiments);
    assert.ok(miss);
    assert.equal(miss.actions.length, 0);
    assert.ok(miss.rejected?.[0]?.reason.includes('未找到参数'));
    assert.ok(miss.rejected?.[0]?.reason.includes('发射角'));
  });

  it('复杂概念问题返回 null 交由模型处理', () => {
    assert.equal(parseLocalExperimentCommand('这页的抛体方程是怎么推导的？', sampleExperiments), null);
    assert.equal(parseLocalExperimentCommand('对比 30 度和 60 度两种情况下的轨迹差异', sampleExperiments), null);
  });
});

describe('pageExperimentBridge 动作执行、失败反馈与撤销', () => {
  it('返回 applied 与 rejected、触发脉冲高亮并支持一键撤销', () => {
    let val = 10;
    let pulseCount = 0;
    const unregister = registerPageExperiment({
      nodeId: 'test_node',
      getState: () => ({
        node_id: 'test_node',
        kind: 'demo',
        title: '测试实验',
        params: [{ key: 'k', label: '刚度', value: val, min: 1, max: 50 }],
        presets: [],
      }),
      takeSnapshot: () => val,
      restoreSnapshot: (snap) => {
        val = snap as number;
      },
      pulseHighlight: () => {
        pulseCount += 1;
      },
      applyAction: (action) => {
        if (action.type === 'set_params' && action.params?.k !== undefined) {
          const before = val;
          val = action.params.k;
          return {
            applied: {
              node_id: 'test_node',
              title: '测试实验',
              type: 'set_params',
              description: `刚度 ${before} → ${val}`,
              diffs: [{ key: 'k', label: '刚度', before, after: val }],
            },
          };
        }
        return {
          applied: null,
          rejected: [{ node_id: 'test_node', type: action.type, reason: '不支持的操作' }],
        };
      },
    });

    try {
      const batch = executePageExperimentActions([
        { node_id: 'test_node', type: 'set_params', params: { k: 25 } },
        { node_id: 'missing_node', type: 'reset' },
      ]);
      assert.equal(batch.applied.length, 1);
      assert.deepEqual(batch.applied[0]?.diffs?.[0], { key: 'k', label: '刚度', before: 10, after: 25 });
      assert.equal(batch.rejected.length, 1);
      assert.ok(batch.rejected[0]?.reason.includes('missing_node'));
      assert.equal(pulseCount, 1);
      assert.equal(val, 25);

      batch.undo();
      assert.equal(val, 10);
    } finally {
      unregister();
    }
  });
});
