import { test, expect } from '@playwright/test';
import type { CanvasDoc } from '../src/canvas/types';

test.beforeEach(async ({ page }) => {
  let work: { document: CanvasDoc; revision: number } | undefined;
  await page.route('**/api/v1/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    const reply = (data: unknown) => route.fulfill({ json: { data, request_id: 'e2e' } });
    if (path.endsWith('/me')) return route.fulfill({ status: 401, json: { error: { code: 'AUTH_REQUIRED' } } });
    if (path.includes('/sessions')) return reply({ session_id: 'deep-e2e', csrf_token: 'csrf' });
    if (path.includes('/plaza') || path.endsWith('/blueprints')) return reply({ items: [], has_more: false });
    const method = route.request().method();
    if (path.endsWith('/works') && method === 'POST') {
      work = { document: route.request().postDataJSON().document, revision: 1 };
    } else if (path.endsWith('/works/deep-work') && work && method === 'PATCH') {
      const { document, expected_revision } = route.request().postDataJSON();
      if (work.revision !== expected_revision) return route.fulfill({ status: 409 });
      work = { document, revision: work.revision + 1 };
    }
    return work && (path.endsWith('/works') || path.endsWith('/works/deep-work'))
      ? reply({ work_id: 'deep-work', ...work })
      : route.fulfill({ status: 404 });
  });
});

test('shared blank canvas starts empty from /workshop and accepts blocks from different subjects', async ({ page }) => {
  await page.goto('/workshop');
  const blank = page.getByRole('button', { name: /新建空白画布/ }).first();
  await expect(blank).toBeVisible();
  await blank.click();
  await expect(page).toHaveURL(/\/canvas$/);
  await expect(page.locator('[data-node]')).toHaveCount(0);
  await page.getByRole('button', { name: '＋ 积木库', exact: true }).click();
  await page.getByRole('searchbox', { name: '搜索积木' }).fill('逐行 Softmax');
  await page.getByRole('button', { name: /^逐行 Softmax/ }).click();
  const palette = page.getByRole('button', { name: '＋ 积木库', exact: true });
  if (!await page.getByRole('searchbox', { name: '搜索积木' }).isVisible()) await palette.click();
  await page.getByRole('searchbox', { name: '搜索积木' }).fill('matrixSource');
  await page.getByRole('button', { name: /^矩阵源/ }).click();
  await expect(page.locator('[data-node]')).toHaveCount(2);
});

test('plaza deep specimen catalog lists six panoramas and opens via ?template=', async ({ page }) => {
  await page.goto('/plaza?tab=specimens&subject=deep');
  await expect(page.getByRole('button', { name: /^深度学习 · \d+$/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[class*="tplCard"]')).toHaveCount(6);
  await page.getByRole('button', { name: /打开实验/ }).first().click();
  await expect(page).toHaveURL(/\/canvas\?template=/);
});

test('attention retains its controls across modes and reports a missing connection', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto('/canvas?template=dlAttention');
  await expect(page).toHaveURL(/\/canvas\?template=dlAttention/);
  const controls = page.getByRole('complementary', { name: '精密控制舱' });
  const dimension = controls.getByRole('slider', { name: /键维度/ });
  await dimension.fill('4');
  await page.getByRole('button', { name: '编辑态', exact: true }).click();
  await expect(page.locator('[data-node-type="studyScores"]')).toBeVisible();
  await page.getByRole('button', { name: '交互仪器态', exact: true }).click();
  await expect(dimension).toHaveValue('4');
  await page.getByRole('button', { name: '编辑态', exact: true }).click();
  await page.getByRole('button', { name: '适应全图' }).click();
  const scores = page.locator('[data-node-type="studyScores"]');
  await scores.getByRole('button', { name: /^移除/ }).click();
  await expect(scores).toHaveCount(0);
  await page.locator('[data-node-type="studyScale"]').getByRole('button', { name: '检查模块' }).click();
  const inspector = page.getByRole('complementary', { name: '结果与参数' });
  await expect(inspector.getByText(/等待：/)).toBeVisible();
  await inspector.getByRole('button', { name: '关闭检查器' }).click();
  await expect(inspector).toBeHidden();
});

test('CNN 积木完整显示卷积与感受野图，卡片之间留出连线空间', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/canvas?template=dl-cnn-resnet');
  await page.getByRole('button', { name: '编辑态', exact: true }).click();
  const blocks = page.locator('[data-node-type="deepStage"]');
  await expect(blocks).toHaveCount(4);

  const figures = blocks.locator('svg[role="img"]');
  await expect(figures).toHaveCount(4);
  for (const figure of await figures.all()) {
    const overflow = await figure.evaluate((element: SVGSVGElement) => {
      const bounds = element.getBBox();
      const { x, y, width, height } = element.viewBox.baseVal;
      return Math.max(x - bounds.x, y - bounds.y, bounds.x + bounds.width - x - width,
        bounds.y + bounds.height - y - height);
    });
    expect(overflow).toBeLessThanOrEqual(0.5);
  }
  const [source, core, receptive, residual] = await blocks.evaluateAll(elements =>
    elements.map(element => {
      const { offsetLeft, offsetTop, offsetWidth, offsetHeight } = element as HTMLElement;
      return { x: offsetLeft, y: offsetTop, width: offsetWidth, height: offsetHeight };
    }));
  expect(source.width).toBeLessThan(340);
  expect(core.width).toBeLessThan(420);
  expect(core.x - source.x - source.width).toBeGreaterThanOrEqual(90);
  expect(receptive.x - core.x - core.width).toBeGreaterThanOrEqual(90);
  expect(residual.y - receptive.y - receptive.height).toBeGreaterThanOrEqual(70);
  const kernelSliderTop = await page.locator('[data-node-type="slider"]').first()
    .evaluate(element => (element as HTMLElement).offsetTop);
  expect(kernelSliderTop - source.y - source.height).toBeGreaterThanOrEqual(50);
  await page.screenshot({ path: testInfo.outputPath('cnn-workbench.png') });
  const scan = blocks.nth(1).getByRole('img', { name: /卷积核逐格扫描/ });
  const output = scan.getByText('输出特征图（点击定位）', { exact: true }).locator('..');
  await output.locator('rect').nth(99).click();
  await expect(scan.getByText(/扫描位置 \(10, 10\)/)).toBeVisible();
});

test('全景模板按实际卡片尺寸留白，仪器图形保持在图框内', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  for (const [kind, ready] of [
    ['la05-eigen-dynamics', '幂次演化'],
    ['biz05-cpm-delivery', '甘特排期推演'],
    ['co04-pipeline-io', '转发开关 CPI 对照'],
    ['phy05-em-fields', '回旋半径 R(B) 与周期 T(B)'],
  ]) {
    await page.goto(`/canvas?template=${kind}`);
    await page.getByRole('button', { name: '编辑态', exact: true }).click();
    await expect(page.locator('[data-node]').getByText(ready, { exact: false }).first()).toBeVisible();
    await expect.poll(async () => page.locator('[data-node]').evaluateAll(elements => {
      const boxes = elements.map(el => el.getBoundingClientRect());
      return boxes.some((a, index) => boxes.slice(index + 1).some(b =>
        Math.min(a.right, b.right) - Math.max(a.left, b.left) > 2 &&
        Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 2));
    }), { message: kind, timeout: 5000 }).toBe(false);
  }

  await page.goto('/canvas?template=dl-mlp-backprop');
  const training = page.locator('[data-pipeline="dl-mlp-backprop"][data-stage="source"] [class*="stageVisualFrame"]');
  await expect(training.locator('canvas')).toBeVisible();
  expect(await training.evaluate(el => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
  expect(await training.locator('canvas').evaluate(el =>
    el.getBoundingClientRect().bottom - el.parentElement!.parentElement!.getBoundingClientRect().bottom,
  )).toBeLessThanOrEqual(1);

  await page.goto('/canvas?template=phy07-geometric-optics');
  const imageLabel = page.locator('svg text').filter({ hasText: /实像 v=/ }).first();
  await expect(imageLabel).toBeVisible();
  expect(await imageLabel.evaluate((el: SVGTextElement) => {
    const { x, width } = el.getBBox();
    const viewBox = el.ownerSVGElement!.viewBox.baseVal;
    return x + width - viewBox.x - viewBox.width;
  })).toBeLessThanOrEqual(0);
});

test('all fourteen workbench graphs open with results at desktop sizes', async ({ page }, testInfo) => {
  test.setTimeout(180_000);
  const { DEEP_TEMPLATES } = await import('../src/canvas/deepTemplates');
  const illustrated = new Set(['dlCnn', 'dlAttention', 'dlOptimizer', 'dlQlearning']);
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  for (const template of DEEP_TEMPLATES) {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/canvas?template=${encodeURIComponent(template.kind)}`);
    await expect(page).toHaveURL(new RegExp(`\\/canvas\\?template=${template.kind}`));
    const result = page.getByRole('complementary', { name: '精密控制舱' });
    await expect(page.locator('[data-instrument-stage]')).toBeVisible();
    await expect(result.getByRole('slider').first()).toBeVisible();
    await page.getByRole('button', { name: '编辑态', exact: true }).click();
    await expect(page.locator('[data-node]').first()).toBeVisible();
    expect(await page.locator('[data-node]').count()).toBeGreaterThan(2);
    if (illustrated.has(template.kind)) {
      await page.getByRole('button', { name: '交互仪器态', exact: true }).click();
      await page.screenshot({ path: testInfo.outputPath(`${template.kind}-1440.png`) });
      await page.setViewportSize({ width: 1280, height: 720 });
      await expect(result.getByRole('heading', { name: '精密控制舱' })).toBeInViewport();
      await page.screenshot({ path: testInfo.outputPath(`${template.kind}-1280.png`) });
    }
  }
  expect(errors).toEqual([]);
});

test('training stays mounted when an instrument view expands and first save switches URL to ?work=', async ({ page }) => {
  await page.goto('/canvas?template=dlManifold');
  await page.getByRole('button', { name: '保存到定象坊' }).click();
  await expect(page).toHaveURL(/\/canvas\?work=/);
  const result = page.locator('[data-instrument-stage]');
  const trainer = result.locator('[data-view-node="mlpTrainer"]');
  await trainer.getByRole('button', { name: '开始训练', exact: true }).click();
  const snapshot = async () => {
    const texts = await trainer.getByText(/Epoch [0-9]+\/2000/).allTextContents();
    return Number(texts[0]?.match(/Epoch (\d+)/)?.[1] ?? 0);
  };
  await expect.poll(snapshot).toBeGreaterThan(1);
  const before = await snapshot();
  await result.getByRole('button', { name: '放大 训练 / 验证损失', exact: true }).click();
  await expect.poll(snapshot).toBeGreaterThan(before);
  const saved = page.waitForResponse((response) => {
    if (response.request().method() !== 'PATCH' || !response.url().includes('/works/')) return false;
    const payload = response.request().postDataJSON();
    return payload.document?.nodes?.some((node: { type: string; params: Record<string, number> }) =>
      node.type === 'studyHiddenLayer' && node.params['宽度'] === 4);
  });
  await result.getByRole('slider', { name: '隐层一宽度', exact: true }).fill('4');
  await expect(trainer.getByRole('button', { name: '开始训练', exact: true })).toBeVisible();
  await expect.poll(snapshot).toBe(0);
  expect((await saved).ok()).toBeTruthy();
  await page.reload();
  await expect(result.getByRole('slider', { name: '隐层一宽度', exact: true })).toHaveValue('4');
});
