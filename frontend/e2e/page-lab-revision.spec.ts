import { expect, test } from '@playwright/test';
import type { PageLab } from '../src/ppt-ai/pageLabTypes';

function lab(title: string, hash: string): PageLab {
  return {
    version: 'page_lab.v1', page_no: 1, title, summary: '正态分布概率实验', explain: [],
    params: [], content_hash: hash, generator: { model: 'fixture', attempts: 1 }, created_at: '2026-12-04T00:00:00Z',
    program: 'function render(input) { return {version: "ppt-ai.view.1", width: 720, height: 420, nodes: ['
      + '{id: "curve", type: "line", x1: 70, y1: 160, x2: 350, y2: 80, style: {stroke: "#2563eb"}},'
      + '{id: "label", type: "text", x: 70, y: 80, text: ' + JSON.stringify('图内：' + title) + '}]}; }',
  };
}

test('剧场按反馈迭代，失败保留预览，回退后只挂载所选版本', async ({ page }) => {
  const original = lab('原始实验', 'original');
  const revised = lab('双端点实验', 'revised');
  const latest = lab('新版配色实验', 'latest');
  const revisionRequests: Array<{ feedback: string; previous: { program: string } }> = [];
  const mounted: string[] = [];
  const document = {
    schema_version: 'scene.v1', title: '正态分布课件', revision: 1,
    pages: [{ page_no: 1, width: 960, height: 540, nodes: [], preparation: { status: 'ready' } }],
  };
  await page.route('**/api/v1/**', async route => {
    const path = new URL(route.request().url()).pathname;
    const reply = (data: unknown) => route.fulfill({ json: { data, request_id: 'revision-test' } });
    const stream = (name: string, data: unknown) => route.fulfill({
      contentType: 'text/event-stream',
      body: 'event: ' + name + '\ndata: ' + JSON.stringify(data) + '\n\n',
    });
    if (path.endsWith('/me')) return route.fulfill({ status: 401 });
    if (path.includes('/sessions')) return reply({ session_id: 'revision-test', csrf_token: 'csrf' });
    if (path.endsWith('/materials/revision-test')) return reply({
      material: { title: document.title, status: 'ready', page_count: 1 },
      slides: [{ page_no: 1, width: 960, height: 540, title: '正态分布', image_url: null }],
      objects: [], candidates: [], job: null, scene_document: document,
    });
    if (path.endsWith('/document')) {
      if (route.request().method() === 'PATCH') {
        mounted.push(route.request().postDataJSON().changes[0].create.demo.content_hash);
        return reply({ revision: 2 });
      }
      return reply(document);
    }
    if (path.endsWith('/ai-lab/stream')) {
      const { revision } = route.request().postDataJSON();
      if (!revision) return stream('done', { lab: original });
      revisionRequests.push(revision);
      if (revisionRequests.length === 1) return stream('error', { message: '模型暂时不可用' });
      return stream('done', { lab: revisionRequests.length === 2 ? revised : latest });
    }
    return route.fulfill({ status: 404 });
  });

  await page.goto('/materials/revision-test/work?mode=edit');
  await page.getByRole('button', { name: '生成实验' }).click();
  const theater = page.getByRole('dialog', { name: '原始实验' }).or(page.getByRole('dialog', { name: '双端点实验' }))
    .or(page.getByRole('dialog', { name: '新版配色实验' }));
  const feedback = theater.getByRole('textbox', { name: '你想修改哪里？' });
  await expect(theater.getByText('图内：原始实验', { exact: true })).toBeVisible();
  await expect(feedback).toBeHidden();
  const revise = theater.getByRole('button', { name: '让 AI 修改' });
  await revise.click();
  await expect(feedback).toBeFocused();
  await feedback.fill('保留右侧读数，把单端点改为双端点');
  const submit = theater.getByRole('button', { name: '生成修改版' });
  await submit.click();
  await expect(theater.getByRole('alert').getByText('模型暂时不可用')).toBeVisible();
  await expect(theater.getByRole('heading', { name: '原始实验', exact: true })).toBeVisible();
  await expect(feedback).toHaveValue('保留右侧读数，把单端点改为双端点');
  await submit.click();
  await expect(theater.getByRole('heading', { name: '双端点实验', exact: true })).toBeVisible();
  expect(revisionRequests[1]).toMatchObject({ feedback: '保留右侧读数，把单端点改为双端点', previous: { program: original.program } });
  await revise.click();
  await feedback.fill('把阴影改成蓝色');
  await submit.click();
  await expect(theater.getByRole('heading', { name: '新版配色实验', exact: true })).toBeVisible();
  expect(revisionRequests[2]).toMatchObject({ feedback: '把阴影改成蓝色', previous: { program: revised.program } });
  await expect(theater.getByText('图内：新版配色实验', { exact: true })).toBeVisible();
  expect(mounted).toEqual([]);
  await theater.getByRole('button', { name: '回到上一版' }).click();
  await expect(theater.getByRole('heading', { name: '双端点实验', exact: true })).toBeVisible();
  await theater.getByRole('button', { name: '挂载到本页', exact: true }).click();
  await expect(theater.getByRole('button', { name: '✓ 已挂载到本页' })).toBeDisabled();
  expect(mounted).toEqual(['revised']);
});
