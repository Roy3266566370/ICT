import { test, expect } from '@playwright/test';

test('direct specimen visits use the preferred subject unless the URL selects one', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('wanxiang:space-prefs:v1:guest', JSON.stringify({ defaultSubject: '深度学习' }));
  });
  const subject = (name: RegExp) => page.getByRole('group', { name: '学科分类' }).getByRole('button', { name });
  await page.goto('/plaza?tab=specimens');
  await expect(subject(/^深度学习 ·/)).toHaveAttribute('aria-pressed', 'true');
  await subject(/^全部标本 ·/).click();
  await page.reload();
  await expect(subject(/^全部标本 ·/)).toHaveAttribute('aria-pressed', 'true');
  await page.goto('/plaza?tab=specimens&subject=calculus');
  await expect(subject(/^高等数学 ·/)).toHaveAttribute('aria-pressed', 'true');
});

test('retired /labs routes smoothly redirect to plaza specimen catalog', async ({ page }) => {
  await page.route('**/api/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname.slice('/api/v1/'.length);
    const reply = (data: unknown) => route.fulfill({ json: { data, request_id: 'e2e' } });
    if (path === 'me') {
      return route.fulfill({
        status: 401,
        json: { error: { code: 'AUTH_REQUIRED', message: '请先登录', retryable: false }, request_id: 'e2e' },
      });
    }
    if (path.startsWith('sessions')) return reply({ session_id: 'labs-redirect', csrf_token: 'csrf', expires_at: '2099-01-01T00:00:00Z', retention_hours: 24 });
    if (path.startsWith('plaza')) return reply({ items: [], has_more: false });
    return route.fulfill({ status: 404, json: {} });
  });

  await page.goto('/labs');
  await expect(page).toHaveURL(/\/plaza\?tab=specimens/);
  await expect(page.getByRole('button', { name: /官方标本柜/ })).toHaveAttribute('aria-pressed', 'true');

  await page.goto('/labs/limits-demo');
  await expect(page).toHaveURL(/\/plaza\?tab=specimens/);
});
