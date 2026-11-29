/// <reference types="vite/client" />

interface ImportMetaEnv {
  /**
   * 后端 API origin（不带 `/api/v1` 前缀）。
   * 留空表示使用同源相对路径 `/api` 连接真实后端（由 Vite dev 代理或 Nginx 反代）。
   */
  readonly VITE_API_BASE?: string;
  /**
   * 仅当显式设为 `'true'` 时启用 `src/api/mockClient.ts` 的纯前端离线示例模式。
   */
  readonly VITE_USE_MOCK?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}