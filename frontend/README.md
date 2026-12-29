# Ja · Agent Studio Frontend

React 19 + TypeScript 5 + Vite 6 + Tailwind CSS 3.4 的独立前端工作台。

## 开发

```bash
pnpm install
pnpm dev
```

Vite 将同源 `/api` 请求代理到 `http://127.0.0.1:8088`。

## 验证与构建

```bash
pnpm typecheck
pnpm build
pnpm preview
```

生产文件仅输出到 `frontend/dist`，不会写入后端目录。

## 安全边界

- Markdown 使用 `react-markdown + remark-gfm`，启用 `skipHtml`，不使用 `rehype-raw` 或 `dangerouslySetInnerHTML`。
- 代码块由 Prism 的 React 组件渲染，支持语言标签和复制反馈。
- API Key 只存在于内存表单，随明确的保存请求发送；主题等非敏感偏好才写入 `localStorage`。
- SSE 使用受控流解析，基于双游标 `Last-Event-ID`（`journalCursor:streamEpoch:liveSequence`）与 `afterCursor` / `X-Ja-Stream-Epoch` 指数退避重连，并区分 `deliveryMode: REPLAY | LIVE`。
