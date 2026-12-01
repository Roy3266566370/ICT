import { expect, test } from '@playwright/test';

test('发布快照可以整理重叠积木，刷新后仍显示原布局', async ({ page }) => {
  await page.route('**/api/v1/work-shares/layout-test', route => route.fulfill({
    json: { data: {
      share_id: 'layout-test', title: '重叠测试',
      document: {
        version: 1, title: '重叠测试', zoom: 1, wires: [], strokes: [],
        nodes: [
          { id: 'first', type: 'slider', x: 60, y: 60, params: { v: 2 } },
          { id: 'second', type: 'slider', x: 60, y: 60, params: { v: 5 } },
        ],
      },
    }, request_id: 'layout-test' },
  }));
  await page.goto('/work-shares/layout-test');
  const first = page.locator('[data-node="first"]');
  const second = page.locator('[data-node="second"]');
  await expect(first).toHaveCSS('top', '60px');
  await expect(second).toHaveCSS('top', '60px');
  await page.getByRole('button', { name: '自动整理排版' }).click();
  await expect.poll(async () => {
    const a = await first.boundingBox();
    const b = await second.boundingBox();
    return Boolean(a && b && (a.x + a.width <= b.x || b.x + b.width <= a.x ||
      a.y + a.height <= b.y || b.y + b.height <= a.y));
  }).toBe(true);
  await page.reload();
  await expect(first).toHaveCSS('top', '60px');
  await expect(second).toHaveCSS('top', '60px');
});

test('只读分享可调滑杆并实时重算矩阵图形', async ({page}) => {
  await page.route('**/api/v1/work-shares/slider-test', route => route.fulfill({
    json: {data: {
      share_id: 'slider-test', title: '矩阵变换分享',
      document: {
        version: 1, title: '矩阵变换分享', zoom: 1, strokes: [],
        nodes: [
          {id: 'angle', type: 'slider', x: 40, y: 60, params: {v: 0, min: 0, max: 1, step: .1}},
          {id: 'rotor', type: 'rotor', x: 290, y: 60, params: {}},
          {id: 'view', type: 'transformView', x: 550, y: 60, params: {}},
        ],
        wires: [
          {id: 'angle-to-rotor', from: 'angle', to: 'rotor'},
          {id: 'rotor-to-view', from: 'rotor', to: 'view'},
        ],
      },
    }},
  }));
  await page.goto('/work-shares/slider-test');
  const slider = page.getByRole('slider', {name: '滑杆值'});
  const arrow = page.getByRole('img', {name: '矩阵作用的网格与单位圆'}).locator('line[stroke="#4F46E5"]');
  await expect(arrow).toHaveAttribute('x2', '320');
  await slider.press('ArrowRight');
  await expect(slider).toHaveValue('0.1');
  await expect(arrow).not.toHaveAttribute('x2', '320');
  await expect(page.locator('[data-node-resize]')).toHaveCount(0);
  await expect(page.locator('[data-node]').getByRole('button', {name: '×', exact: true})).toHaveCount(0);
});
