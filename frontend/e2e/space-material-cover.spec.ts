import { expect, test } from '@playwright/test';

test('个人主页显示新建和导入课件的首页封面', async ({ page }) => {
  const materials: string[] = [];
  const errors: string[] = [];

  page.on('response', response => {
    if (response.status() === 404 && /\/renders\/s01\.png(?:\?|$)/.test(response.url())) {
      errors.push(response.url());
    }
  });

  try {
    await page.goto('/living');
    await page.getByRole('button', { name: /新建课件/ }).click();
    const title = '封面回归验收课件';
    await page.getByRole('textbox', { name: '课件标题' }).fill(title);
    await page.getByRole('button', { name: '用这个模板开始' }).click();
    await page.waitForURL(/\/materials\/[^/]+\/work/);
    const created = new URL(page.url()).pathname.split('/')[2]!;
    materials.push(created);
    await page.getByRole('button', { name: '互动预览', exact: true }).click();
    const packages: string[] = [];
    for (const name of [/导出工程备份/, /下载离线交互课件/]) {
      const button = page.getByRole('button', { name });
      if (!await button.isVisible()) await page.locator('summary[aria-label="导出与分享"]').click();
      const [download] = await Promise.all([page.waitForEvent('download'), button.click()]);
      const file = test.info().outputPath(download.suggestedFilename());
      await download.saveAs(file);
      packages.push(file);
    }

    for (const file of packages) {
      await page.goto('/space');
      await page.locator('input[type=file][accept*=".xsproj"]').setInputFiles(file);
      await page.waitForURL(/\/materials\/[^/]+\/work/);
      const imported = new URL(page.url()).pathname.split('/')[2]!;
      expect(materials).not.toContain(imported);
      materials.push(imported);
    }

    await page.goto('/space');
    const library = page.getByRole('region', { name: '我的内容' });
    for (const id of materials) {
      const cover = library.locator('a[href^="/materials/' + id + '/work"] [data-kind=material]');
      await cover.scrollIntoViewIfNeeded();
      await expect.soft(cover.getByText(title, { exact: true })).toBeVisible({ timeout: 5000 });
    }
    expect(errors).toEqual([]);
  } finally {
    if (materials.length) {
      const session = await page.request.get('/api/v1/sessions/current');
      const { data } = await session.json();
      for (const id of materials) {
        const response = await page.request.delete('/api/v1/materials/' + id, {
          headers: { 'X-CSRF-Token': data.csrf_token, Origin: new URL(page.url()).origin },
        });
        expect.soft(response.status(), '清理测试课件 ' + id).toBe(204);
      }
    }
  }
});
