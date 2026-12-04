import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test } from '@playwright/test';
import { attentionPanorama } from './fixtures/attentionPanorama';
import { buildStarterExperimentForRule } from '../src/canvas/aiCompose';
import type { CanvasDoc } from '../src/canvas/types';

test('固定注意力实验从编排预览应用到画布，缩放/掩码/头数三个控件驱动权重', async ({ page, browser }, testInfo) => {
  const plan = buildStarterExperimentForRule(attentionPanorama);
  const { prompt, title, summary, preferredView, inputs, outputs, controls } = attentionPanorama;
  plan.add_nodes[0]!.rule_spec = { prompt, title, summary, preferredView, inputs: inputs!, outputs: outputs!, controls_hint: controls.map(control => control.label) };
  plan.add_nodes.unshift({ ref: 'note', type: 'textNote', text: '观察缩放与掩码如何改变同一行的注意力分布。' });
  let savedDoc: CanvasDoc | undefined;
  await page.route('**/api/v1/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    const reply = (data: unknown) => route.fulfill({ json: { data, request_id: 'panorama-e2e' } });
    if (path.endsWith('/ai-compose')) return reply(plan);
    if (path.endsWith('/ai-rule-block')) return reply(attentionPanorama);
    if (path.endsWith('/me')) return route.fulfill({ status: 401, json: { error: { code: 'AUTH_REQUIRED' } } });
    if (path.includes('/sessions')) return reply({ session_id: 'panorama-e2e', csrf_token: 'csrf' });
    if (path.endsWith('/works') && route.request().method() === 'POST') savedDoc = route.request().postDataJSON().document;
    if (savedDoc && path.endsWith('/work-shares/panorama')) return reply({ share_id: 'panorama', title, document: savedDoc });
    if (savedDoc && (path.endsWith('/works') || path.endsWith('/works/panorama'))) return reply({ work_id: 'panorama', document: savedDoc, revision: 1 });
    return route.fulfill({ status: 404 });
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/workshop');
  await page.getByRole('button', { name: /新建空白画布/ }).first().click();
  const applyPlan = async () => {
    await page.getByRole('button', { name: /AI 搭实验/ }).click();
    const dialog = page.getByRole('dialog', { name: /AI 自动搭实验/ });
    await dialog.getByRole('textbox').fill(prompt);
    await dialog.getByRole('button', { name: /生成编排方案/ }).click();
    await dialog.locator('summary').filter({ hasText: /本次 AI 现造/ }).click();
    await expect(dialog.getByRole('button', { name: '一键应用到画布' })).toBeEnabled();
    await expect(dialog.getByRole('region', { name: 'B · 缩放点积' })).toBeVisible();
    await dialog.getByRole('button', { name: '一键应用到画布' }).click();
    await expect(dialog).toBeHidden();
  };
  await applyPlan();
  await page.getByRole('button', { name: '交互仪器态', exact: true }).click();
  const stage = page.locator('[data-instrument-stage]');
  const comparison = stage.getByRole('region', { name: 'B · 缩放点积' }).first();
  const headOne = await comparison.getByRole('cell').evaluateAll(cells => cells.map(cell => cell.getAttribute('title')));
  const weight = comparison.getByRole('cell', { name: /^0\.669761/ });
  await expect(weight).toHaveCount(2);
  await stage.getByRole('slider', { name: '缩放系数', exact: true }).fill('2');
  await expect(weight).toHaveCount(0);
  await expect(comparison.getByRole('cell', { name: /^0\.804429/ }).first()).toBeVisible();
  await stage.getByRole('slider', { name: '缩放系数', exact: true }).fill('1');
  await expect(weight).toHaveCount(2);
  const headTwo = await stage.getByRole('slider', { name: '注意力头数', exact: true }).fill('2')
    .then(() => comparison.getByRole('cell').evaluateAll(cells => cells.map(cell => cell.getAttribute('title'))));
  expect(headTwo).not.toEqual(headOne);
  await stage.getByRole('slider', { name: '注意力头数', exact: true }).fill('1');
  await expect(weight).toHaveCount(2);
  await stage.getByRole('slider', { name: '因果掩码', exact: true }).fill('1');
  await expect(comparison.getByRole('cell', { name: '0', exact: true })).toBeVisible();
  await stage.getByRole('button', { name: '完整注意力', exact: true }).click();
  await expect(weight).toHaveCount(2);
  await stage.getByRole('button', { name: '因果注意力', exact: true }).click();
  await expect(comparison.getByRole('cell', { name: '0', exact: true })).toBeVisible();
  const firstPanel = stage.getByRole('region', { name: 'A · 原始点积' }).first();
  const desktopA = await firstPanel.boundingBox();
  const desktopB = await comparison.boundingBox();
  expect(desktopB!.x).toBeGreaterThan(desktopA!.x);
  expect(desktopB!.y).toBe(desktopA!.y);
  await page.screenshot({ path: testInfo.outputPath('attention-1440.png') });

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(comparison).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  const mobileA = await firstPanel.boundingBox();
  const mobileB = await comparison.boundingBox();
  expect(mobileB!.y).toBeGreaterThan(mobileA!.y);
  await comparison.scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath('attention-390.png') });
  const mobileMask = stage.getByRole('slider', { name: '因果掩码', exact: true });
  await mobileMask.fill('0');
  await expect(comparison.getByRole('cell', { name: '0', exact: true })).toHaveCount(0);
  await mobileMask.fill('1');

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole('button', { name: '保存到定象坊' }).click();
  await expect(page).toHaveURL(/work=panorama/);
  expect(savedDoc?.wires).toHaveLength(4);
  expect(savedDoc?.nodes.find(node => node.type === 'aiRuleBlock')?.payload).toContain('"preferredView":"panels"');
  await page.reload();
  await page.getByRole('button', { name: '交互仪器态', exact: true }).click();
  await expect(comparison.getByRole('cell', { name: '0', exact: true })).toBeVisible();

  await page.goto('/work-shares/panorama');
  const shareStage = page.locator('[data-node-type="universalStageView"]');
  const shareComparison = shareStage.getByRole('region', { name: 'B · 缩放点积' });
  await expect(shareComparison.getByRole('cell', { name: '0', exact: true })).toBeVisible();
  const maskSlider = page.locator('[data-node-type="slider"]').filter({ hasText: '因果掩码' }).getByRole('slider');
  await maskSlider.press('ArrowLeft');
  await expect(shareComparison.getByRole('cell', { name: '0', exact: true })).toHaveCount(0);

  const dimensions = { page_no: 1, width: 1600, height: 900 };
  const snapshot = {
    title, page_count: 1, pages: [dimensions],
    scene_document: { schema_version: '1.0', revision: 1, title, pages: [{
      ...dimensions, preparation: { status: 'ready' },
      nodes: [{
        id: 'attention', name: title, type: 'workshop_plugin', x: 40, y: 40, width: 1520, height: 820,
        rotation: 0, z: 1, opacity: 1, viewer_editable: true, style: {}, base_style: {}, text: '',
        workshop_plugin: { template_kind: 'custom-work', title, doc: savedDoc },
      }],
    }] },
  };
  const htmlPath = testInfo.outputPath('attention-offline.html');
  execFileSync('py', ['-3.11', '-X', 'utf8', '-c', [
    'import json, sys',
    'from pathlib import Path',
    'from app.offline import render_offline_deck',
    'Path(sys.argv[1]).write_text(render_offline_deck(json.load(sys.stdin), "test", lambda *_: None), encoding="utf-8")',
  ].join('\n'), htmlPath], { cwd: resolve('../backend'), input: JSON.stringify(snapshot) });
  const offline = await browser.newContext({ offline: true });
  try {
    const deck = await offline.newPage();
    await deck.goto(pathToFileURL(htmlPath).href);
    await expect(deck.locator('script[data-offline-runtime="lite"]')).toHaveCount(1);
    const instrument = deck.locator('[data-scene-workshop-plugin] [data-instrument-stage]');
    const offlineComparison = instrument.getByRole('region', { name: 'B · 缩放点积' }).first();
    await expect(offlineComparison.getByRole('cell', { name: '0', exact: true })).toBeVisible();
    const offlineMask = instrument.getByRole('slider', { name: '因果掩码', exact: true });
    await offlineMask.fill('0');
    await expect(offlineComparison.getByRole('cell', { name: '0', exact: true })).toHaveCount(0);
    await deck.screenshot({ path: testInfo.outputPath('attention-offline.png') });
  } finally {
    await offline.close();
  }

  await page.goto('/canvas?work=panorama');
  await page.getByRole('button', { name: '编辑态', exact: true }).click();
  const cards = page.locator('[data-node]');
  await expect(cards).toHaveCount(6);
  const measureCards = () => cards.evaluateAll(elements => elements.map(element => {
    const card = element as HTMLElement;
    return { id: card.dataset.node, x: card.offsetLeft, y: card.offsetTop, w: card.offsetWidth, h: card.offsetHeight };
  }));
  const before = await measureCards();
  await applyPlan();
  await page.getByRole('button', { name: '编辑态', exact: true }).click();
  await expect(cards).toHaveCount(12);
  await expect(page.locator('[data-wire]')).toHaveCount(8);
  await expect.poll(async () => {
    const layout = await measureCards();
    return layout.some((a, index) => layout.slice(index + 1).some(b =>
      a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h));
  }).toBe(false);
  for (const card of (await measureCards()).slice(0, 6)) {
    expect({ x: card.x, y: card.y }).toEqual(expect.objectContaining({
      x: before.find(old => old.id === card.id)?.x, y: before.find(old => old.id === card.id)?.y,
    }));
  }
});
