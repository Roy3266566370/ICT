import { expect, test, type Page } from '@playwright/test';
import type { CanvasDoc } from '../src/canvas/types';

const workId = 'wk_autosave';
const draftKey = `wanxiang.canvas.v1:guest:work:${workId}`;
const serverDoc: CanvasDoc = { version: 1, title: '云端画布', zoom: 1, nodes: [], wires: [], strokes: [] };

async function mockWorkspace(page: Page) {
  await page.route('**/api/v1/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    const reply = (data: unknown) => route.fulfill({ json: { data, request_id: 'e2e' } });
    if (path.endsWith('/me')) {
      return route.fulfill({ status: 401, json: { error: { code: 'AUTH_REQUIRED' } } });
    }
    if (path.includes('/sessions')) return reply({ session_id: 'guest', csrf_token: 'csrf', expires_at: '2099-01-01T00:00:00Z' });
    if (path.endsWith('/workshop/blueprints')) return reply({ items: [] });
    return route.fulfill({ status: 404 });
  });
}

async function hideDocument(page: Page) {
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

test('a saved Ka slider reaches and adjusts near its lower bound in both controls', async ({ page }) => {
  await mockWorkspace(page);
  await page.addInitScript((doc: CanvasDoc) => {
    localStorage.setItem('wanxiang.canvas.v1:guest', JSON.stringify(doc));
  }, {
    ...serverDoc,
    nodes: [{ id: 'ka', type: 'slider', text: '酸解离常数 Ka', x: 60, y: 60,
      params: { v: 0.005, min: 0, max: 0.01, step: 0.005 } }],
  });
  await page.goto('/canvas');
  const card = page.locator('[data-node="ka"]');
  await card.getByRole('button', { name: '检查模块' }).click();
  const slider = card.getByRole('slider');
  const inspector = page.getByRole('region', { name: '模块数据与参数' }).getByRole('slider');
  const box = await slider.boundingBox();
  if (!box) throw new Error('Ka slider is not visible');
  const midY = box.y + box.height / 2;
  await page.mouse.move(box.x + box.width / 2, midY);
  await page.mouse.down();
  await page.mouse.move(box.x + 1, midY, { steps: 10 });
  await page.mouse.up();
  await expect(slider).toHaveValue('0');
  await expect(inspector).toHaveValue('0');
  await inspector.press('ArrowRight');
  await expect(inspector).toHaveValue('0.0001', { timeout: 3000 });
  await expect(card.getByText('0.0001', { exact: true })).toBeVisible();
  await expect(slider).toHaveValue('0.0001');
  await inspector.press('Home');
  await expect(slider).toHaveValue('0');
});

test('account recovery opens only that scope’s canvas draft', async ({ page }) => {
  await mockWorkspace(page);
  const user = { user_id: 'reader', username: 'reader', email: 'reader@example.test', display_name: 'Reader',
    status: 'active', created_at: '2026-10-01T00:00:00Z', email_verification: 'verified' };
  const me = { user, csrf_token: 'auth-csrf',
    session: { session_id: 'reader-session', expires_at: '2099-01-01T00:00:00Z', idle_expires_at: '2099-01-01T00:00:00Z' },
    profile: { bio: '', occupation: '', school: '', phone: '', interests: [], preferred_subject: '', default_entry: 'space',
      updated_at: user.created_at } };
  await page.addInitScript((doc) => {
    localStorage.setItem('wanxiang.canvas.v1:guest', JSON.stringify({ ...doc, title: '访客草稿' }));
    localStorage.setItem('wanxiang.canvas.v1:user:reader', JSON.stringify({ ...doc, title: '个人草稿' }));
  }, serverDoc);
  let restoreAccount!: () => void;
  const restoring = new Promise<void>((resolve) => { restoreAccount = resolve; });
  await page.route('**/api/v1/me', async (route) => {
    await restoring;
    await route.fulfill({ json: { data: me, request_id: 'e2e' } });
  });

  const title = page.getByRole('textbox', { name: '画布标题' });
  try {
    await page.goto('/canvas');
    await expect(page.getByText('正在恢复工作空间…')).toBeVisible();
    await expect(title).toHaveCount(0);
  } finally {
    restoreAccount();
  }
  await expect(title).toHaveValue('个人草稿');
});

test('hiding a canvas queues its latest edit behind the confirmed cloud revision', async ({ page }) => {
  await mockWorkspace(page);
  let allowFirst!: () => void;
  const firstPending = new Promise<void>((resolve) => { allowFirst = resolve; });
  const received: { title: string; revision: number }[] = [];
  await page.route(`**/api/v1/works/${workId}`, async (route) => {
    let document = serverDoc;
    let revision = 1;
    if (route.request().method() === 'PATCH') {
      const payload = route.request().postDataJSON() as { document: CanvasDoc; expected_revision: number };
      document = payload.document;
      received.push({ title: document.title, revision: payload.expected_revision });
      if (received.length === 1) await firstPending;
      revision = payload.expected_revision + 1;
    }
    await route.fulfill({ json: { data: { work_id: workId, document, revision }, request_id: 'e2e' } });
  });
  await page.goto(`/canvas?work=${workId}`);
  const title = page.getByRole('textbox', { name: '画布标题' });
  await expect(title).toHaveValue(serverDoc.title);
  try {
    await title.fill('第一笔修改');
    await expect.poll(() => received.length).toBe(1);
    await title.fill('最后一笔修改');
    await hideDocument(page);
    await expect.poll(() => page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? '{}').doc?.title, draftKey))
      .toBe('最后一笔修改');
    expect(received).toEqual([{ title: '第一笔修改', revision: 1 }]);
  } finally {
    allowFirst();
  }
  await expect.poll(() => received).toEqual([
    { title: '第一笔修改', revision: 1 },
    { title: '最后一笔修改', revision: 2 },
  ]);
  await expect.poll(() => page.evaluate((key) => localStorage.getItem(key), draftKey)).toBeNull();
});

test('a rejected hidden-page save keeps a recoverable work draft', async ({ page }) => {
  await mockWorkspace(page);
  let allowSave = false;
  await page.route(`**/api/v1/works/${workId}`, (route) => {
    const patch = route.request().method() === 'PATCH';
    if (patch && !allowSave) return route.fulfill({ status: 503 });
    const document = patch ? route.request().postDataJSON().document : serverDoc;
    return route.fulfill({ json: { data: { work_id: workId, document, revision: patch ? 2 : 1 }, request_id: 'e2e' } });
  });
  await page.goto(`/canvas?work=${workId}`);
  const title = page.getByRole('textbox', { name: '画布标题' });
  await expect(title).toHaveValue(serverDoc.title);
  await title.fill('失败后仍可恢复');
  await hideDocument(page);
  await expect(page.getByText('同步失败', { exact: true })).toBeVisible();
  allowSave = true;
  await page.reload();
  await expect(title).toHaveValue('失败后仍可恢复');
  await expect.poll(() => page.evaluate((key) => localStorage.getItem(key), draftKey)).toBeNull();
});

test('personal space deletes local and cloud blueprints through their respective storage', async ({ page }) => {
  await mockWorkspace(page);
  const sub = { nodes: [], wires: [], ports: [] };
  await page.addInitScript((local) => {
    localStorage.setItem('xiangsheng.customBlocks.v1', JSON.stringify([local]));
  }, { id: 'local-test', title: '本机积木示例', createdAt: 1, sub });
  const deleted: string[] = [];
  await page.route(/\/api\/v1\/workshop\/blueprints(?:[/?]|$)/, (route) => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() === 'DELETE') {
      deleted.push(path.split('/').pop()!);
      return route.fulfill({ status: 204 });
    }
    const items = deleted.length ? [] : [{
      id: 'cloud-test', kind: 'composite', title: '云端积木示例',
      blueprint: { sub: { ...sub, summary: '云端示例' } },
    }];
    return route.fulfill({ json: { data: { items }, request_id: 'e2e' } });
  });
  page.on('dialog', (dialog) => void dialog.accept());
  await page.goto('/space');
  const assets = page.getByRole('region', { name: '个人资产与备份管家' });
  const profile = page.locator('[aria-label="访客档案"]');
  const manage = assets.getByRole('button', { name: '管理自研积木', exact: true });
  await expect(manage).toBeVisible();
  const profileHeight = (await profile.boundingBox())?.height;
  expect(profileHeight).toBeGreaterThan(0);
  await manage.click();
  const list = page.getByRole('dialog', { name: '自研积木清单' });
  await expect(list.getByRole('link', { name: '云端积木示例' })).toBeVisible();
  expect((await profile.boundingBox())?.height).toBe(profileHeight);
  await page.keyboard.press('Escape');
  await expect(list).toBeHidden();
  await expect(manage).toBeFocused();

  await page.setViewportSize({ width: 390, height: 844 });
  await manage.click();
  await expect(list).toBeVisible();
  const bounds = (await list.boundingBox())!;
  expect(bounds.x).toBeGreaterThanOrEqual(0);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(390);
  await list.getByRole('button', { name: '删除积木 云端积木示例' }).click();
  await expect(list.getByRole('link', { name: '云端积木示例' })).toHaveCount(0);
  expect(deleted).toEqual(['cloud-test']);
  await list.getByRole('button', { name: '删除积木 本机积木示例' }).click();
  await expect(list.getByText('暂无自研积木')).toBeVisible();
  await list.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(list).toBeHidden();
  await expect(manage).toHaveCount(0);
  expect(deleted).toEqual(['cloud-test']);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('xiangsheng.customBlocks.v1') ?? 'null'))).toEqual([]);
});
