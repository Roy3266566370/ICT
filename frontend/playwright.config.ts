import { defineConfig, devices } from '@playwright/test';

/** 仓库验收命令从 frontend 根目录执行；用例与手动配置仍集中在 e2e/。 */
export default defineConfig({
  testDir: './e2e',
  testIgnore: ['**/legacy-labs/**'],
  timeout: 120_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  retries: 0,
  reporter: [['list']],
  use: {
    baseURL: process.env.E2E_BASE_URL || 'http://127.0.0.1:5173',
    viewport: { width: 1600, height: 1000 },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    actionTimeout: 15_000,
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'], channel: 'chrome' } }],
});
