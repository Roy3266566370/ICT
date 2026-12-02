import { expect, test } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  const materialId = 'mat_annotation_e2e';
  const materialPath = `/api/v1/materials/${materialId}`;
  const slide = {page_no: 1, id: 'one', width: 960, height: 540, nodes: [], modified: true};
  const document = {schema_version: '1.0', revision: 1, title: '板书验收', source_key: 'annotation-e2e', pages: [slide]};
  await page.route('**/api/v1/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.startsWith('/api/v1/sessions')) {
      return route.fulfill({json: {data: {session_id: 'ses_annotation_e2e', csrf_token: 'test-token', expires_at: '2099-01-01T00:00:00Z'}}});
    }
    if (path === materialPath) {
      return route.fulfill({json: {data: {
        material: {id: materialId, title: document.title, status: 'ready', page_count: 1},
        scene_document: document, slides: [], objects: [], candidates: [], job: null,
      }}});
    }
    if (path === materialPath + '/document') return route.fulfill({json: {data: document}});
    return route.fulfill({status: 404, json: {error: {code: 'NOT_FOUND', message: 'Unavailable in fixture'}}});
  });
  await page.goto(`/materials/${materialId}/work?mode=preview`);
  await page.getByRole('button', {name: /板书$/}).click();
});

test('板书工具栏和收起后的笔图标都能拖动，展开时保留选中的工具', async ({ page }) => {
  const annotation = page.getByRole('toolbar', {name: '课堂板书工具条'});
  await annotation.getByRole('button', {name: '擦除'}).click();
  const collapse = annotation.getByRole('button', {name: '收起板书工具栏'});
  const start = (await collapse.boundingBox())!;
  await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
  await page.mouse.down();
  await page.mouse.move(start.x + start.width / 2 + 60, start.y + start.height / 2 + 100, {steps: 5});
  await page.mouse.up();
  const moved = (await collapse.boundingBox())!;
  expect(moved.x - start.x).toBeCloseTo(60, 0);
  expect(moved.y - start.y).toBeCloseTo(100, 0);
  await collapse.click();
  const expand = annotation.getByRole('button', {name: '展开板书工具栏'});
  await expect(expand).toBeFocused();
  await expect(annotation.getByRole('button')).toHaveCount(1);
  const compact = (await expand.boundingBox())!;
  expect(compact.x).toBeCloseTo(moved.x, 0);
  expect(compact.y).toBeCloseTo(moved.y, 0);
  await page.mouse.move(compact.x + compact.width / 2, compact.y + compact.height / 2);
  await page.mouse.down();
  await page.mouse.move(compact.x + compact.width / 2 - 40, compact.y + compact.height / 2 + 50, {steps: 5});
  await page.mouse.up();
  await expect(expand).toBeVisible();
  const compactMoved = (await expand.boundingBox())!;
  expect(compactMoved.x - compact.x).toBeCloseTo(-40, 0);
  expect(compactMoved.y - compact.y).toBeCloseTo(50, 0);
  await expand.press('Enter');
  await expect(annotation.getByRole('button', {name: '擦除'})).toHaveAttribute('aria-pressed', 'true');
  await annotation.getByRole('button', {name: '完成'}).click();
  await expect(annotation).toBeHidden();
});

test('钢笔和荧光笔各自记住颜色与粗细，预览和放映均能应用设置', async ({ page }) => {
  const annotation = page.getByRole('toolbar', {name: '课堂板书工具条'});
  const pen = page.getByRole('group', {name: '钢笔颜色'});
  const highlighter = page.getByRole('group', {name: '荧光笔颜色'});
  const board = page.getByLabel('课堂板书批注层');
  const penWidth = annotation.getByRole('group', {name: '钢笔粗细'});
  const highlighterWidth = annotation.getByRole('group', {name: '荧光笔粗细'});
  const strokeHeight = (index: number) => board.locator('path').nth(index).evaluate(path => (path as SVGPathElement).getBBox().height);
  const draw = async (offset: number) => {
    const box = (await board.boundingBox())!;
    await page.mouse.move(box.x + 100, box.y + box.height / 2 + offset);
    await page.mouse.down();
    await page.mouse.move(box.x + 200, box.y + box.height / 2 + offset, {steps: 4});
    await page.mouse.up();
  };

  await expect(pen.getByRole('button')).toHaveCount(10, {timeout: 3000});
  await pen.getByRole('button', {name: '紫色'}).click();
  await expect(penWidth.getByRole('button', {name: '中', pressed: true})).toBeVisible({timeout: 3000});
  await penWidth.getByRole('button', {name: '细', exact: true}).click();
  await draw(0);
  await expect(board.locator('path').last()).toHaveAttribute('fill', '#7c3aed');
  const fine = await strokeHeight(0);
  await penWidth.getByRole('button', {name: '特粗'}).click();
  await draw(15);
  expect(await strokeHeight(1)).toBeGreaterThan(fine * 3);
  expect(await strokeHeight(0)).toBeCloseTo(fine);

  await annotation.getByRole('button', {name: /荧光笔$/}).click();
  await expect(highlighter.getByRole('button')).toHaveCount(8);
  await highlighter.getByRole('button', {name: '湖蓝'}).click();
  await expect(highlighterWidth.getByRole('button', {name: '中', pressed: true})).toBeVisible();
  await highlighterWidth.getByRole('button', {name: '细', exact: true}).click();
  await draw(30);
  await expect(board.locator('path').last()).toHaveAttribute('fill', '#38bdf8');
  await expect(board.locator('path').last()).toHaveAttribute('opacity', '0.38');
  await annotation.getByRole('button', {name: /钢笔$/}).click();
  await expect(pen.getByRole('button', {name: '紫色'})).toHaveAttribute('aria-pressed', 'true');
  await expect(penWidth.getByRole('button', {name: '特粗', pressed: true})).toBeVisible();
  await annotation.getByRole('button', {name: /荧光笔$/}).click();
  await expect(highlighter.getByRole('button', {name: '湖蓝'})).toHaveAttribute('aria-pressed', 'true');
  await expect(highlighterWidth.getByRole('button', {name: '细', exact: true, pressed: true})).toBeVisible();
  await annotation.getByRole('button', {name: '完成'}).click();

  await page.getByRole('button', {name: '演示', exact: true}).click();
  const pointerMenu = page.getByRole('menu', {name: '指针选项'});
  const openPointerMenu = async () => {
    await page.keyboard.press('Shift+F10');
    await page.getByRole('menuitem', {name: '指针选项'}).click();
  };
  await openPointerMenu();
  await pointerMenu.getByRole('menuitemradio', {name: '荧光笔'}).click();
  await openPointerMenu();
  await pointerMenu.getByRole('menuitem', {name: '墨迹颜色'}).click();
  const palette = page.getByRole('menu', {name: '墨迹颜色'});
  await expect(palette.getByRole('menuitemradio', {name: '湖蓝'})).toHaveAttribute('aria-checked', 'true');
  await palette.getByRole('menuitemradio', {name: '珊瑚红'}).click();
  await expect(board).toHaveCSS('cursor', /data:image\/svg\+xml.*%23fb7185.*crosshair/);
  await openPointerMenu();
  await pointerMenu.getByRole('menuitem', {name: '笔迹粗细'}).click();
  const widths = page.getByRole('menu', {name: '笔迹粗细'});
  await expect(widths.getByRole('menuitemradio', {checked: true})).toHaveText('细');
  await widths.getByRole('menuitemradio', {name: '特粗', exact: true}).click();
  await draw(60);
  await expect(board.locator('path').last()).toHaveAttribute('fill', '#fb7185');
  expect(await strokeHeight(3)).toBeGreaterThan(await strokeHeight(2) * 3);
});

test('窄屏上也能操作全部板书工具、色块和粗细预设', async ({ page }) => {
  await page.setViewportSize({width: 390, height: 700});
  const toolbar = page.getByRole('toolbar', {name: '课堂板书工具条'});
  const white = toolbar.getByRole('button', {name: '白色'});
  await white.click();
  await expect(white).toHaveAttribute('aria-pressed', 'true');
  const thick = toolbar.getByRole('group', {name: '钢笔粗细'}).getByRole('button', {name: '特粗'});
  await thick.click();
  await expect(thick).toHaveAttribute('aria-pressed', 'true');
  expect(await toolbar.evaluate(({clientWidth, scrollWidth}) => scrollWidth - clientWidth)).toBeLessThanOrEqual(1);
  const done = toolbar.getByRole('button', {name: '完成'});
  const pen = toolbar.getByRole('button', {name: '钢笔'});
  expect((await done.boundingBox())?.y).toBe((await pen.boundingBox())?.y);
  await done.click();
  await expect(toolbar).toBeHidden();
});

test('画笔光标跟随墨色，橡皮擦显示作用范围且悬停不会擦除笔迹', async ({ page }) => {
  const toolbar = page.getByRole('toolbar', {name: '课堂板书工具条'});
  const board = page.getByLabel('课堂板书批注层');
  await toolbar.getByRole('button', {name: '紫色'}).click();
  await expect(board).toHaveCSS('cursor', /data:image\/svg\+xml.*%237c3aed.*crosshair/, {timeout: 3000});
  const box = (await board.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.click(x, y);
  await expect(board.locator('path')).toHaveCount(1);

  await toolbar.getByRole('button', {name: '擦除'}).click();
  const outline = board.locator('[data-eraser-outline]');
  await page.mouse.move(x, y);
  await expect(outline).toBeVisible();
  const ring = (await outline.boundingBox())!;
  expect(Math.abs(ring.x + ring.width / 2 - x)).toBeLessThan(1);
  expect(Math.abs(ring.y + ring.height / 2 - y)).toBeLessThan(1);
  await expect(board.locator('path')).toHaveCount(1);
  await page.mouse.click(x, y);
  await expect(board.locator('path')).toHaveCount(0);
  await toolbar.getByRole('button', {name: '擦除'}).hover();
  await expect(outline).toBeHidden();

  await toolbar.getByRole('button', {name: '荧光笔'}).click();
  await toolbar.getByRole('button', {name: '湖蓝'}).click();
  await expect(board).toHaveCSS('cursor', /data:image\/svg\+xml.*%2338bdf8.*crosshair/);
});
