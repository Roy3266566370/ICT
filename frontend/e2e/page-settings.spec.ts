import {expect, test} from '@playwright/test';
import {presetTheme} from '../src/document/themes';
import type {SceneDocument} from '../src/document/types';

test('页面设置可直接换背景、选择动画并在放映中播放', async ({page}) => {
  const materialId = 'mat_page_settings_e2e';
  const base = `/api/v1/materials/${materialId}`;
  const document: SceneDocument = {
    schema_version: '1.0', revision: 1, title: '页面设置验收', source_key: 'page-settings-e2e',
    theme: presetTheme('minimal-ink', '16:9'),
    pages: [1, 2].map(page_no => ({
      page_no, id: String(page_no), width: 960, height: 540, nodes: [], modified: true, preparation: {status: 'ready'},
    })),
  };
  await page.route('**/api/v1/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.startsWith('/api/v1/sessions')) return route.fulfill({json: {data: {
      session_id: 'ses_page_settings', csrf_token: 'test-token', expires_at: '2099-01-01T00:00:00Z',
    }}});
    if (path === base) return route.fulfill({json: {data: {
      material: {id: materialId, title: document.title, status: 'ready', page_count: 2},
      scene_document: document, slides: [], objects: [], candidates: [], job: null,
    }}});
    if (path === `${base}/document`) {
      if (route.request().method() === 'PATCH') {
        for (const change of route.request().postDataJSON().changes) {
          if (change.page_action?.kind !== 'page_metadata') continue;
          Object.assign(document.pages.find(slide => slide.page_no === change.page_no)!, change.page_action.patch);
        }
        document.revision += 1;
        return route.fulfill({json: {data: {revision: document.revision}}});
      }
      return route.fulfill({json: {data: document}});
    }
    return route.fulfill({status: 404, json: {error: {code: 'NOT_FOUND', message: 'Unavailable in fixture'}}});
  });

  await page.goto(`/materials/${materialId}/work?mode=edit`);
  const settings = page.getByRole('complementary', {name: '对象属性'});
  await expect(settings.getByRole('heading', {name: '页面设置'})).toBeVisible();
  await expect(settings.getByRole('tab', {name: '本页', exact: true})).toHaveCount(0);
  await expect(settings.getByRole('heading', {name: '换页动画'})).toBeVisible();
  await settings.getByText('主题母版', {exact: true}).click();
  await expect(settings.getByLabel('显示页码')).toBeVisible();
  await expect(settings.getByLabel('页面背景色')).toBeVisible();

  await expect(settings.getByText('选择文件', {exact: true})).toBeVisible();
  await settings.getByLabel('背景图片', {exact: true}).setInputFiles({
    name: 'background.png', mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACAAAAAUCAIAAABj86gYAAAAI0lEQVR4nGN89u43Ay0BE01NH7Vg1IJRC0YtGLVg1IJhYwEA41gC9/AOLZIAAAAASUVORK5CYII=', 'base64'),
  });
  await expect(settings.getByText('已应用背景图片')).toBeVisible();

  const effect = settings.getByLabel('切换效果');
  await expect(effect.getByRole('option')).toHaveCount(8);
  const play = settings.getByRole('button', {name: '预览动画'});
  await expect(play).toBeDisabled({timeout: 3000});
  await effect.selectOption({label: '居中展开'});
  const duration = settings.getByRole('slider', {name: '动画时长'});
  await expect(duration).toHaveValue('320');
  await duration.press('End');
  await expect(duration).toHaveAttribute('aria-valuetext', '2 秒');
  const editCanvas = page.getByLabel('可编辑画布第 1 页');
  const scene = editCanvas.locator('[data-scene-page]');
  const animation = editCanvas.locator('[data-transition="split"]');
  await scene.evaluate(element => element.setAttribute('data-preview-test', 'original'));
  await play.click();
  await expect(animation).toHaveCSS('animation-name', /slideSplit/);
  await expect(animation).toHaveCSS('animation-duration', '2s');
  const firstStart = await animation.evaluate(element => element.getAnimations()[0]!.startTime);
  await play.click();
  await expect.poll(() => animation.evaluate(element => element.getAnimations()[0]?.startTime)).toBeGreaterThan(Number(firstStart));
  await expect(scene).toHaveAttribute('data-preview-test', 'original');
  await expect(animation).toHaveCount(0);
  await settings.getByRole('button', {name: '应用到全部页面', exact: true}).last().click();
  await expect.poll(() => document.pages.map(slide => slide.transition)).toEqual([
    {kind: 'split', duration_ms: 2000}, {kind: 'split', duration_ms: 2000},
  ]);
  await page.getByRole('button', {name: '互动预览'}).click();
  await page.getByRole('button', {name: '演示', exact: true}).click();
  await page.keyboard.press('ArrowRight');
  const slide = page.getByLabel('幻灯片第 2 页');
  await expect(slide).toHaveAttribute('data-transition', 'split');
  await expect(slide).toHaveCSS('animation-name', /slideSplit/);
  await expect(slide).toHaveCSS('animation-duration', '2s');
});
