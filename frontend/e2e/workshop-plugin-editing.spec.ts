import { expect, test } from '@playwright/test';
import { presetTheme } from '../src/document/themes';
import type { CanvasDoc } from '../src/canvas/types';

test('定象坊插件在编辑态按 PPT 对象拖动、双击进入、固定画布缩放并支持新实验页', async ({ page, context }) => {
  const pages = [{
    page_no: 1, id: 'one', notes: '', width: 960, height: 540, modified: true, preparation: {status: 'ready'},
    nodes: [{
      id: 'u_taylor', type: 'workshop_plugin', name: 'Taylor 展开与余项', x: 120, y: 20, width: 820, height: 430,
      rotation: 0, z: 1, opacity: 1, locked: false, hidden: false, deleted: false, text: '', base_text: null,
      style: {}, base_style: {}, source_element_id: null, viewer_editable: true,
      workshop_plugin: {template_kind: 'taylor-error', title: 'Taylor 展开与余项', category: '高等数学'},
    }],
  }];
  const document = {schema_version: '1.0', revision: 1, title: '插件编辑验收', source_key: 'plugin-editing-e2e', pages,
    theme: presetTheme('minimal-ink','16:9')};
  const materialId = 'mat_plugin_edit_e2e';
  const path = `/api/v1/materials/${materialId}`;
  const session = {session_id: 'ses_plugin_edit_e2e', csrf_token: 'test-token', expires_at: '2099-01-01T00:00:00Z', retention_hours: 24};
  const savedCanvas: CanvasDoc = {
    version: 1, title: '我的连线实验', zoom: 1, strokes: [],
    nodes: [
      {id: 'note', type: 'textNote', x: 30, y: 10, text: '原画布中的观察便签', params: {}},
      {id: 'slider', type: 'slider', x: 30, y: 200, params: {value: 0.4}},
      {id: 'record', type: 'spark', x: 390, y: 170, params: {}},
    ],
    wires: [{id: 'original-wire', from: 'slider', to: 'record'}],
  };
  await context.route('**/api/v1/**', async route => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname.startsWith('/api/v1/sessions')) return route.fulfill({json: {data: session}});
    if (pathname === '/api/v1/works') return route.fulfill({json: {data: {
      works: [{work_id: 'wk_canvas_preview', title: savedCanvas.title, node_count: savedCanvas.nodes.length}],
    }}});
    if (pathname === '/api/v1/works/wk_canvas_preview') return route.fulfill({json: {data: {document: savedCanvas}}});
    if (pathname === path) return route.fulfill({json: {data: {
      material: {id: materialId, title: document.title, status: 'ready', page_count: 1},
      scene_document: document, slides: [], objects: [], candidates: [], job: null,
    }}});
    if (pathname === path + '/document') {
      if (route.request().method() === 'PATCH') {
        document.revision += 1;
        return route.fulfill({json: {data: {revision: document.revision}}});
      }
      return route.fulfill({json: {data: document}});
    }
    return route.fulfill({status: 404, json: {error: {code: 'NOT_FOUND', message: 'Unavailable in fixture'}}});
  });

  await page.goto(`/materials/${materialId}/edit?page=1`);
  const editor = page.locator('[data-free-editor]');
  const canvas = editor.getByLabel('可编辑画布第 1 页');
  const plugin = canvas.locator('[data-scene-workshop-plugin]');
  const stage = plugin.locator('[data-instrument-stage]');
  const host = plugin.locator('.slideWorkshopBoardHost');
  await expect(stage).toBeVisible();
  await expect(plugin.locator('[inert]')).toHaveCount(1);
  await expect(host).toHaveCSS('width', '1120px');
  await expect(host).toHaveCSS('height', '640px');
  await expect(host).not.toHaveCSS('transform', 'none');

  const chartSize = await stage.locator('[data-stage-chart]').evaluate(element => [element.clientWidth, element.clientHeight]);
  const originalLeft = await plugin.evaluate(element => parseFloat(element.style.left));
  const pluginBox = (await plugin.boundingBox())!;
  await page.mouse.move(pluginBox.x + pluginBox.width / 2, pluginBox.y + pluginBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(pluginBox.x + pluginBox.width / 2 + 36, pluginBox.y + pluginBox.height / 2 + 20, {steps: 4});
  await page.mouse.up();
  expect(await plugin.evaluate(element => parseFloat(element.style.left))).toBeGreaterThan(originalLeft);
  await expect(plugin.locator('[inert]')).toHaveCount(1);

  const quickFormat = editor.getByRole('toolbar', {name:'对象快捷格式'});
  const previewButton = editor.getByRole('button', {name:'查看搭建画布', exact:true});
  await previewButton.click();
  const experimentPreview = page.getByRole('dialog', {name:'定象坊搭建画布'});
  await expect(experimentPreview).toBeVisible();
  const previewCanvas = experimentPreview.locator('[data-canvas-viewport]');
  const firstBlock = previewCanvas.locator('[data-node]').first();
  await expect(firstBlock).toBeInViewport({ratio:0.99});
  await expect(previewCanvas.locator('[data-wire]').first()).toHaveAttribute('d', /^M.+ C/);
  const fittedBlock = (await firstBlock.boundingBox())!;
  await experimentPreview.getByRole('button', {name:'放大画布'}).click();
  await expect.poll(async () => (await firstBlock.boundingBox())!.width).toBeGreaterThan(fittedBlock.width);
  await experimentPreview.getByRole('button', {name:'适应画布'}).click();
  await expect(firstBlock).toBeInViewport({ratio:0.99});
  await page.keyboard.press('Escape');
  await expect(experimentPreview).toBeHidden();
  await expect(previewButton).toBeFocused();

  await quickFormat.getByRole('button', {name:'操作内部实验'}).click();
  await expect(plugin.locator('[inert]')).toHaveCount(0);
  await expect(quickFormat.getByRole('button', {name:'退出内部操作'})).toBeVisible();
  await expect(quickFormat.getByRole('button', {name:'铺满幻灯片'})).toBeVisible();

  const se = editor.getByRole('button', {name:'缩放手柄 se'});
  const handleBox = (await se.boundingBox())!;
  await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(handleBox.x - 110, handleBox.y - 70, {steps: 5});
  await page.mouse.up();
  await expect(host).toHaveCSS('width', '1120px');
  await expect(host).toHaveCSS('height', '640px');
  expect(await stage.locator('[data-stage-chart]').evaluate(element => [element.clientWidth, element.clientHeight])).toEqual(chartSize);

  await quickFormat.getByRole('button', {name:'铺满幻灯片'}).click();
  await expect(plugin).toHaveCSS('width', '960px');
  await expect(plugin).toHaveCSS('height', '540px');
  await editor.getByRole('button', {name:'撤销编辑'}).click();
  await expect(plugin).not.toHaveCSS('width', '960px');

  await page.keyboard.press('Escape');
  await expect(plugin.locator('[inert]')).toHaveCount(1);
  await plugin.dblclick();
  await expect(plugin.locator('[inert]')).toHaveCount(0);

  await page.keyboard.press('Escape');
  const frameBox = (await canvas.boundingBox())!;
  const beforeClipDrag = (await plugin.boundingBox())!;
  await page.mouse.move(beforeClipDrag.x + beforeClipDrag.width / 2, beforeClipDrag.y + 24);
  await page.mouse.down();
  await page.mouse.move(beforeClipDrag.x + beforeClipDrag.width / 2 - 170, beforeClipDrag.y + 24, {steps: 4});
  await page.mouse.up();
  await expect(plugin).toHaveCSS('clip-path', 'none');
  const clickPoint = {x: frameBox.x + frameBox.width / 2, y: frameBox.y + frameBox.height - 8};
  await page.mouse.click(clickPoint.x, clickPoint.y);
  await expect(plugin).not.toHaveCSS('clip-path', 'none');
  await expect(plugin.locator('[inert]')).toHaveCount(1);

  await editor.getByRole('button', {name:'插入定象坊插件', exact:true}).click();
  const picker = page.getByRole('dialog', {name:'插入定象坊交互插件'});
  await expect(picker.getByRole('button', {name:'插入到本页'})).toHaveAttribute('aria-pressed', 'true');
  await picker.getByRole('button', {name:'新建实验页插入'}).click();
  await picker.getByRole('searchbox').fill('CNN');
  await picker.getByRole('button', {name:/CNN 卷积扫描与感受野沙盘/}).click();
  const experimentCanvas = editor.getByLabel('可编辑画布第 2 页');
  await expect(experimentCanvas).toBeVisible();
  const inserted = experimentCanvas.locator('[data-scene-workshop-plugin]');
  await expect(inserted).toBeVisible();
  expect(await inserted.evaluate(element => parseFloat(element.style.width))).toBeGreaterThan(700);
  expect(await inserted.evaluate(element => parseFloat(element.style.height))).toBeGreaterThan(400);

  const cnn = inserted.locator('[data-instrument-stage]');
  await expect(cnn.locator('[data-stage-chart] svg').first()).toBeVisible();
  await expect(cnn.locator('input[aria-label="卷积核预设"]')).toBeVisible();
  await expect(cnn.locator('input[aria-label="网络深度 1–12"]')).toBeVisible();
  const cnnStageBox = (await cnn.boundingBox())!;
  const cnnChartBox = (await cnn.locator('[data-stage-chart]').boundingBox())!;
  expect(cnnStageBox.y + cnnStageBox.height - cnnChartBox.y - cnnChartBox.height).toBeLessThan(40);

  await previewButton.click();
  await expect(previewCanvas.getByText('3×3 卷积滑窗扫描', {exact:true})).toBeVisible();
  await expect(previewCanvas.locator('[data-wire]').first()).toHaveAttribute('d', /^M.+ C/);
  await experimentPreview.getByRole('button', {name:'关闭预览'}).click();
  await expect(experimentPreview).toBeHidden();

  await editor.getByRole('button', {name:'插入定象坊插件', exact:true}).click();
  await picker.getByRole('tab', {name:'我的作品'}).click();
  await picker.getByRole('button', {name:/我的连线实验/}).click();
  await previewButton.click();
  await expect(previewCanvas.getByText('原画布中的观察便签', {exact:true})).toBeVisible();
  await expect(previewCanvas.locator('[data-wire="original-wire"]')).toHaveAttribute('d', /^M.+ C/);
  const source = (await previewCanvas.locator('[data-node="slider"]').boundingBox())!;
  const target = (await previewCanvas.locator('[data-node="record"]').boundingBox())!;
  expect(source.x + source.width).toBeLessThan(target.x);
});
