import { expect, test } from '@playwright/test';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { PageLab } from '../src/ppt-ai/pageLabTypes';

const focusPages = [5, 6, 9, 14, 18, 22];

test('旧矩阵课件六页可生成按页实验，变换次序实验可挂载并保存', async ({ page }) => {
  test.setTimeout(420_000);
  const file = resolve('..', '用空间视角理解矩阵运算.pptx');
  test.skip(!existsSync(file), '需要位于项目根目录的原始矩阵课件');

  await page.goto('/living');
  await page.locator('input[type=file][accept*=".pptx"]').setInputFiles(file);
  await expect(page).toHaveURL(/\/materials\/[^/]+\/work/, { timeout: 60_000 });
  const workUrl = new URL(page.url()).pathname;
  const base = '/api/v1' + workUrl.replace(/\/work$/, '');
  await expect.poll(async () => {
    const result = await page.request.get(base);
    return (await result.json()).data?.job?.stage;
  }, { timeout: 180_000, intervals: [1000, 2000, 4000] }).toBe('awaiting_confirmation');

  const csrfResponse = await page.request.get('/api/v1/sessions/current');
  expect(csrfResponse.ok()).toBe(true);
  const token = (await csrfResponse.json()).data.csrf_token as string;
  const headers = { 'X-CSRF-Token': token, Origin: new URL(page.url()).origin };
  const document = await page.request.get(base + '/document');
  expect(document.ok()).toBe(true);
  const slides = (await document.json()).data.pages as Array<{ page_no: number; nodes: unknown[] }>;
  expect(slides).toHaveLength(24);
  for (const no of focusPages) {
    expect(slides.find(slide => slide.page_no === no)?.nodes.length, 'P' + no + '保留原稿对象').toBeGreaterThan(0);
    const response = await page.request.post(base + '/pages/' + no + '/ai-lab', { data: { force: true }, headers, timeout: 90_000 });
    expect(response.ok(), 'P' + no + ' ' + await response.text()).toBe(true);
    const lab = (await response.json()).data.lab as PageLab;
    expect(lab.page_no).toBe(no);
    expect(lab.verification?.dynamic_response_verified).toBe(true);
    expect(lab.verification?.deterministic_recheck?.status).toBe('passed');
    if (no === 5) expect(lab.recipe_id).toBe('linalg_transform_order');
    if (no === 14) expect(lab.recipe_id).toBe('linalg_svd_steps');
  }

  await page.goto(workUrl + '?page=5&mode=edit');
  const editor = page.locator('[data-free-editor]');
  await editor.getByRole('button', { name: '生成实验' }).click();
  const stage = page.getByRole('dialog').filter({ hasText: '生成实验 · 第 5 页' });
  await expect(stage.getByText('先旋转，再拉伸（SR）', { exact: true })).toBeVisible();
  await expect(stage.getByText('先拉伸，再旋转（RS）', { exact: true })).toBeVisible();
  await expect(stage.getByText('示例数据', { exact: true })).toBeVisible();
  await stage.getByRole('button', { name: '挂载到本页', exact: true }).click();
  await stage.getByRole('button', { name: '关闭并查看本页' }).click();
  await page.getByRole('button', { name: '互动预览', exact: true }).click();
  await page.reload();
  const slide = page.getByLabel('幻灯片第 5 页', { exact: true });
  await expect(slide.locator('[data-scene-demo]')).toBeVisible();
  await expect(slide.getByText('先旋转，再拉伸（SR）', { exact: true })).toBeVisible();
});
