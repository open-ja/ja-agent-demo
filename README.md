<!-- @author kongweiguang -->

# Ja Agent Demo

[![OpenJa](https://img.shields.io/badge/Community-OpenJa-06D6E8.svg)](https://github.com/open-ja)
[![Ja Core](https://img.shields.io/badge/Framework-Ja%200.3.7-111316.svg)](https://github.com/open-ja/ja)
[![Docs](https://img.shields.io/badge/Docs-Starlight-111827.svg)](https://open-ja.github.io/ja-docs/)
[![License](https://img.shields.io/badge/License-Apache%202.0-blue.svg)](LICENSE)
[![JDK](https://img.shields.io/badge/JDK-21%2B-blue.svg)](#快速启动本机-magpie-零配置)

`ja-agent-demo` 是 **[OpenJa](https://github.com/open-ja)** 社区下 `io.github.kongweiguang:ja-*`（`0.3.7`）的独立参考应用：后端使用 Java 21、Spring Boot 3.5 与真实 [Ja Agent Runtime](https://github.com/open-ja/ja)（[官方文档](https://open-ja.github.io/ja-docs/)），引入短坐标模块 `ja-spring-boot-starter`、`ja-store-jdbc`、`ja-store-local`、`ja-skills`、`ja-mcp`、`ja-protocol`、`ja-observability` 与 `ja-testkit`（以及 `livekit-agents-java` 实时语音扩展），前端使用 React 19 + Vite。兼容协议 API 包括 OpenAI Completions / Responses、Anthropic Messages、DeepSeek（OpenAI-compatible）和 Google Gemini，并内置 5 套 `/api/v1/compat/*` 多协议转接端点、延迟工具搜索（`tool_search` + BM25）、`ProtocolPlayground` 在线演练面板与独立 LiveKit 实时语音模式。

- Maven 后端：`backend/`，独立 Maven 工程，根包 `io.github.kongweiguang.ja.demo`
- 前端：`frontend/`，独立前端工程；后端不修改该目录
- 许可证：Apache-2.0

## 快速启动（本机 Magpie 零配置）

先决条件：JDK 21、Maven 3.9+、Node.js（`^22.15.0 || >=23.5.0`），以及本机已运行 Pi/Magpie（仅在 `provider`、`model` 与 `base-url` 全部留空且 `api` 为 `openai-completions` 时启用零配置 Magpie 预设）。默认后端访问：

```text
http://127.0.0.1:3425/v1
model: auto/deepseek-v4.1-flash
api: openai-completions
thinking-level: HIGH
```

在仓库根目录执行（确保 `JAVA_HOME` 指向 JDK 21，且其 `bin` 目录在 `PATH` 中）：

```powershell
java -version
mvn -f backend/pom.xml spring-boot:run
```

另一个终端启动前端（按 `frontend/package.json` 的 `packageManager` 使用 pnpm 10.33.0）：

```powershell
Set-Location frontend
pnpm install --frozen-lockfile
pnpm dev -- --host 127.0.0.1
```

Vite 开发地址为 `http://localhost:5173` 或 `http://127.0.0.1:5173`，后端默认为 `http://127.0.0.1:8088`。后端已允许这两个开发源及 `Last-Event-ID`、`X-Request-Id` 请求头。

默认使用统一存储配置 `ja.storage.mode: jdbc`（`ja.storage.local.dir: ./data/ja-data`），数据库采用文件 H2：`jdbc:h2:file:./data/ja-demo;AUTO_SERVER=TRUE;MODE=PostgreSQL`（由 `JdbcAgentSchema.install` 安装 5 表 ACID WAL v2 Schema：`ja_schema_meta`、`ja_session_index`、`ja_session_wal`、`ja_session_attachment`、`ja_tool_output`；附件默认内联 `payload_bytes`，超长工具输出经 `JdbcToolOutputStore` 落表）。工作目录不同会改变相对目录；生产建议显式设置绝对 JDBC URL。重启后会话与分支历史保留。

## 密钥解析与安全边界

后端**不把 API Key 写入源码、YAML、测试或日志**。实时 Provider 按以下顺序解析：

1. 前端通过 `PUT /api/v1/config` 提交的 `apiKey`，只保存在进程内存，并与当前 credential route 绑定；
2. 环境变量 `JA_LLM_API_KEY`、`MAGPIE_API_KEY`、`OPENAI_API_KEY`（也支持对应 Provider 的 `ANTHROPIC_API_KEY` / `DEEPSEEK_API_KEY` / `GEMINI_API_KEY`）；
3. 仅当 `ja.demo.read-local-pi-auth=true`、当前 provider 为 `magpie` 且运行目标是精确配置的 Magpie origin（默认 `http://127.0.0.1:3425`）时，才读取 `~/.pi/agent/models.json`。Pi 配置中的 `providers.magpie.baseUrl` 必须与当前 route 的规范化 `scheme://host:port` 完全相同；`localhost`、`127.0.0.1` 与 `::1` 不会互相视为别名。

对于 Google Gemini（`api: google-gemini` / `provider: google`），后端默认使用官方 origin `https://generativelanguage.googleapis.com/v1beta` 与 `GEMINI_API_KEY`；若自定义 URL 中包含 `{model}` 或 `{modelId}` 模板占位符，系统只解析一次规范化路由与 origin，从而保留官方 origin 校验、环境变量凭证匹配与多模态能力声明。

对于无需密钥的本地端点（如 Ollama / vLLM），请在配置中显式设置 `authenticationMode: ANONYMOUS`（或启动环境变量 `JA_LLM_CREDENTIAL_ID=ja:anonymous`）。匿名模式与 `demo` 模式均禁止携带 `apiKey`，切换到 `ANONYMOUS` 或 `demo` 时会立即清除内存中的手工密钥；切回 `API_KEY` 时会恢复该 Provider 的默认 `credentialId`。

默认开发配置开启第 3 项，因此本机可零配置连接 Magpie；`prod` profile 强制关闭。该文件绝不落盘到应用数据目录、绝不写日志、绝不返回前端。配置响应只包含 `hasApiKey`、`apiKeySource`（`manual` / `env` / `local-pi` / `none`）和固定脱敏掩码，`apiKey` 是 write-only 字段。`clearApiKey=true` 只清除内存中的手工密钥，不会修改环境或 Pi 文件。

生产应通过 secret manager 注入 `JA_LLM_API_KEY`，不要把真实密钥放入命令历史、镜像或配置仓库。

## 配置热切换

`GET /api/v1/config` 读取脱敏配置；`PUT /api/v1/config` 局部更新。支持：

- `mode`: `live` / `demo`
- `api`: `openai-completions` / `openai-responses` / `anthropic-messages` / `google-gemini` / `demo-sim`
- `authenticationMode`: `API_KEY` / `ANONYMOUS`（匿名模式对应 `ja:anonymous`，禁止携带 `apiKey`）
- `provider`、`model`、`endpoint`、`thinkingLevel`、`systemPrompt`
- `toolExecutionMode`: `PARALLEL` / `SEQUENTIAL`
- `maxTurns`: 1–100

`endpoint` 可填写 Base URL（如 `http://127.0.0.1:3425/v1`）或完整协议 URL；公开配置保留用户填写的 Base URL，内部按 API 类型补全 `/chat/completions`、`/responses` 或 `/messages`。配置变更在存在活动 Run 时返回 `409`，新 Runtime 与旧 Runtime 共用同一个 JDBC `SessionStore`，不会重写历史。

`POST /api/v1/config/validate` 提供无副作用的路由预览与校验（不会修改状态、不会保存或回显密钥），返回 `valid`、`resolvedEndpoint`、`normalizedOrigin`、`authenticationMode` 与安全错误信息。

`POST /api/v1/config/test` 向当前 Provider 发送极短探测请求，返回实测延迟、模型、截断回复或安全错误；`demo` 模式无需网络即可返回就绪结果。

常用环境变量：

| 变量 | 默认值 |
| --- | --- |
| `JA_DEMO_PORT` | `8088` |
| `JA_DEMO_MODE` | `live` |
| `JA_LLM_PROVIDER` | `""`（三项均为空且 `JA_LLM_API=openai-completions` 时回退 `magpie`） |
| `JA_LLM_API` | `openai-completions` |
| `JA_LLM_MODEL` | `""`（同上条件回退 `auto/deepseek-v4.1-flash`） |
| `JA_LLM_BASE_URL` | `""`（同上条件回退 `http://127.0.0.1:3425/v1`） |
| `JA_LLM_THINKING_LEVEL` | `HIGH` |
| `JA_DEMO_READ_LOCAL_PI_AUTH` | `true`（prod 为 `false`）|
| `JA_DEMO_DB_URL` | 本机文件 H2；prod 为 PostgreSQL |

> 说明：`JA_LLM_PROVIDER`、`JA_LLM_MODEL`、`JA_LLM_BASE_URL` 默认均为 `""`；仅当三者全部留空且 `JA_LLM_API=openai-completions` 时，后端才会启用本机 Magpie 预设三元组（`magpie` / `auto/deepseek-v4.1-flash` / `http://127.0.0.1:3425/v1`）。

无网或 CI 可启动时设置 `JA_DEMO_MODE=demo`，或通过配置接口切换到 `demo`。内置 `demo-sim` 提供流式思考、真实工具闭环、并行调用、进度更新、Steer 和取消演示，不需要密钥。

## REST + SSE 契约

统一前缀 `/api/v1`，**创建运行**与**订阅/重连 SSE** 严格分离：

- 系统与配置：`GET /health`、`GET /config`、`PUT /config`、`POST /config/validate`、`POST /config/test`、`GET /capabilities`、`GET /skills/{name}`
- 运行时与运维：`GET /runtime/diagnostics`、`GET /mcp/servers`、`POST /mcp/servers/{id}/refresh`、`GET /observability/summary`、`GET /output-contracts`、`GET /profiles`
- 会话与幂等查询：`GET /sessions`、`POST /sessions`、`GET /sessions/{sessionId}`、`PATCH /sessions/{sessionId}`、`DELETE /sessions/{sessionId}`、`GET /sessions/{sessionId}/context`、`GET /sessions/{sessionId}/operations/{operationKey}`、`GET /sessions/{sessionId}/tree`、`POST /sessions/{sessionId}/branch`、`POST /sessions/{sessionId}/compact`、`GET /sessions/{sessionId}/attachments/{attachmentId}`
- 创建与查询运行：`POST /sessions/{sid}/runs`（支持 `application/json` 与 `multipart/form-data`，通过 `operationKey` 保证幂等，返回 `202`）、`GET /sessions/{sid}/runs/{rid}`（权威 `RunSnapshot`）、`GET /sessions/{sid}/runs/{rid}/output`
- 双游标 SSE 流：`GET /sessions/{sid}/runs/{rid}/events` 返回 `text/event-stream` 与 `X-Ja-Stream-Epoch`，支持 `Last-Event-ID` 与 `afterCursor`（`journalCursor:streamEpoch:liveSequence`）；连接断开或超时仅释放订阅，不会取消后台运行
- 命令、审批、子任务与未知结果核对：
  - `POST /sessions/{sid}/runs/{rid}/commands`（`STEER` / `FOLLOW_UP` / `PAUSE` / `RESUME` / `CANCEL`）
  - `GET /sessions/{sid}/runs/{rid}/suspension`、`POST /sessions/{sid}/runs/{rid}/suspension/items/{iid}`
  - `GET/POST /sessions/{sid}/runs/{rid}/children`、`POST /sessions/{sid}/runs/{rid}/children/wait`、`POST /sessions/{sid}/runs/{rid}/children/{cid}/cancel`
  - `GET /sessions/{sid}/runs/{rid}/outcomes`、`POST /sessions/{sid}/runs/{rid}/outcomes/{intentId}`
- 多协议转接网关（`ja-protocol` + `ProtocolSseBridge`，独立 `:compat` 会话分区，前端内置 **`ProtocolPlayground`** 一键演练与代码片段复制）：
  - `POST /api/v1/compat/openai/chat/completions`（OpenAI Chat Completions，支持 `stream: true/false`）
  - `POST /api/v1/compat/anthropic/messages`（Anthropic Messages，支持具名 SSE 流式与同步 JSON）
  - `POST /api/v1/compat/gemini/generate`（Google Gemini，默认同步 JSON，`?alt=sse` 流式）
  - `POST /api/v1/compat/agui/run`（AG-UI 1.0 事件流）
  - `POST /api/v1/compat/aisdk/chat`（Vercel AI SDK UI Message Stream v1，默认流式携带 `x-vercel-ai-ui-message-stream: v1`，支持 `?stream=false`）
- LiveKit 实时语音模式（完全隔离于文本会话）：
  - `GET /api/v1/voice/status`（LiveKit / Speech 管线脱敏就绪探测）
  - `POST /api/v1/voice/sessions`、`GET /api/v1/voice/sessions/{voiceSessionId}`、`DELETE /api/v1/voice/sessions/{voiceSessionId}`
  - `POST /api/v1/voice/sessions/{voiceSessionId}/interrupt`（即时打断播报并取消在途 Ja Run）
  - `POST /api/v1/voice/sessions/{voiceSessionId}/say`（支持 `chat` 与 `echo` 文本注入）

### Ja 0.3.7 关键语义与对齐说明

- **延迟工具搜索（Deferred Tool Search）与多协议网关**：默认开启 `ja.agent.tool-search.enabled=true`（内置 `tool_search` + 纯 JDK 字段加权 BM25），常驻工具与延迟工具分离加载以保护 Prompt Cache 前缀；前端 Capabilities Inspector 展示 Deferred 分组徽章，`ToolCallCard` 专项渲染 `tool_search` 命中芯片，并内置 **`ProtocolPlayground`** 支持 5 套协议（OpenAI / Anthropic / Gemini / AG-UI 1.0 / Vercel AI SDK v1）在线试跑与片段复制。
- **短坐标与 5 表 ACID WAL v2 存储**：后端依赖通过 `ja-bom` 管理 `io.github.kongweiguang:ja-*` `0.3.7` 短坐标与统一 `ja.storage.*` 配置；`ja-store-jdbc` 安装 5 张表（`ja_schema_meta`、`ja_session_index`、`ja_session_wal`、`ja_session_attachment`、`ja_tool_output`），附件默认内联 `payload_bytes`，超长工具输出经 `JdbcToolOutputStore` 落表；在 `local` 模式下由 `LocalStorageBundle`（单层 64 字符 SHA-256 分区目录）统一管理并支持删除级联清理。
- **持久控制命令、`PAUSED` 与 `EXTERNAL_CALL`**：`STEER`、`FOLLOW_UP`、`PAUSE` 与 `RESUME` 均经 `ja_run_command` 持久化；支持安全边界暂停/恢复（`RunState.PAUSED`）以及客户端执行的外部工具委派（`SuspensionKind.EXTERNAL_CALL` / `browser_capture_context`）。
- **内置内容守卫与大输出卸载**：默认启用 `PromptInjectionGuardrail`（`BLOCK`）、`PiiRedactionGuardrail` 与工具输出卸载（`OffloadingToolOutputProjector` + `read_tool_output`）。
- **`CANCEL_REQUESTED` 与 `CANCELLED` 分离**：取消请求通过 `CancelResult` 区分意图落盘（`CANCEL_REQUESTED`，活动节点仍会续租并安全提交已确认工具事实）与终态已确认（`CANCELLED`）；子任务取消同样返回真实状态。前端与子任务父句柄选择严格区分两者，不把 `CANCEL_REQUESTED` 当作已完成取消或可用父 Run。
- **`maxCost` 预算与 `CostEstimator`**：Demo Profile 配置了 `maxCost`（USD `1.00` / `5.00`），运行时通过 `DEMO_COST_ESTIMATOR`（`CostEstimator`）满足 `REQUIRE_PRICING` 定价校验并在视图层展示预算比例。
- **回放标识 `deliveryMode` 与未知结果码 `C0409`**：SSE 帧载荷携带 `deliveryMode`（`REPLAY` | `LIVE`），前端在重放历史挂起/未知结果里程碑（`run.suspended` / `run.outcome_unknown`）时不提前断流，仅在实时挂起/未知结果处暂停；启动提交结果不确定时返回 `RUN_ADMISSION_OUTCOME_UNKNOWN`（`C0409`），调用方应按原 `operationKey` 通过 `GET /sessions/{sessionId}/operations/{operationKey}` 核对，不得换 key 盲目重试。
- **优雅排空与默认 Profile 启动**：配置热切换与停机通过 `AgentRuntime.drain(Duration)`（`RUNNING -> DRAINING -> CLOSING -> CLOSED`）执行两阶段排空；未指定输出合同的运行通过 `AgentSession.startWithProfileDefaults(ProfileRunRequest)` 启动。

错误统一为 RFC 7807 `application/problem+json`，包含 `code`、`requestId`、`retryable`，不返回堆栈或密钥。Actuator 暴露 `/actuator/health`、`/actuator/info`、`/actuator/metrics`。

## 内置工具与 Skills

- 常驻只读且并发安全：`system_time`、`server_metrics`、`calculate`、`knowledge_search`
- 常驻非只读、串行：`batch_diagnostic_job`，约 2.5 秒，每 500ms 通过 `ToolUpdateSink` 推送进度并响应取消
- 客户端外部工具（`ToolExecutionTarget.EXTERNAL` / `SuspensionKind.EXTERNAL_CALL`）：`browser_capture_context`（挂起并由前端浏览器上下文回填）
- 延迟工具（`DemoDeferredTools`，标记 `@JaTool(deferred = true)`，开启 `ja.agent.tool-search.enabled=true` 后由 `tool_search` + BM25 按需检索加载）：
  - `lookup_invoice`（tags: `billing`, `finance`）
  - `inspect_service_health`（tags: `ops`, `health`, `monitoring`）
  - `query_support_ticket`（tags: `support`, `crm`）
  - `get_sla_policy`（tags: `policy`, `compliance`）
- Skills：`incident-triage`、`java-backend-review`，正文通过 `GET /api/v1/skills/{name}` 按需读取

计算器是限定四则运算、括号和十进制数字的递归下降解析器，不使用脚本引擎。`AuditMiddleware` 通过 Micrometer 记录 Model/Tool 耗时与 Token 计数，指标 tag 不使用 Run ID，避免无界基数。

## 测试与生产打包

离线测试使用 `demo` 模式、H2 内存库和 `MockWebServer`，不访问真实 LLM：

```powershell
# Ensure JAVA_HOME and PATH select an installed JDK 21.
java -version
mvn -B -f backend/pom.xml test
mvn -B -f backend/pom.xml package
```

可执行 Jar 位于 `backend/target/ja-agent-demo-backend.jar`。生产默认使用 `prod` profile 和 PostgreSQL：

```powershell
$env:JA_DEMO_DB_URL = 'jdbc:postgresql://127.0.0.1:5432/ja_demo'
$env:JA_DEMO_DB_USERNAME = 'ja_demo'
$env:JA_DEMO_DB_PASSWORD = '<from-secret-manager>'
$env:JA_LLM_API_KEY = '<from-secret-manager>'
java -jar backend/target/ja-agent-demo-backend.jar --spring.profiles.active=prod
```

同源部署前端时，先在 `frontend/` 安装锁文件依赖并构建，再将构建产物作为外部静态目录启动（不会修改前端源码）：

```powershell
Set-Location frontend
pnpm install --frozen-lockfile
pnpm build
Set-Location ..
```

启动后端时使用显式绝对路径（或通过环境变量 `SPRING_WEB_RESOURCES_STATIC_LOCATIONS` 提供），不要依赖相对工作目录的 `file:./frontend/dist/`：

```powershell
# 将 /abs/path/to/ja-agent-demo 替换为本机仓库的绝对路径
java -jar backend/target/ja-agent-demo-backend.jar `
  --spring.profiles.active=prod `
  --spring.web.resources.static-locations=file:/abs/path/to/ja-agent-demo/frontend/dist/,classpath:/static/
```

此时浏览器通过后端同源访问页面和 `/api/v1`，不需要开启开发 CORS。相对路径会随进程工作目录或服务启动目录变化而失效，因此生产启动应使用上述绝对路径或环境变量。也可按部署流程把 `frontend/dist` 内容复制到后端 static 资源目录后重新打包。

## 后端分层

```text
domain         Ja 的 Session / Run / Tool / Middleware 领域接口与不可变值对象
application    RuntimeConfig、RuntimeManager、CredentialResolver、ConnectionTester
infrastructure DemoSimulatedProvider、@JaTool 常驻与延迟工具（DemoDeferredTools）、AuditMiddleware、JDBC/Skills/MCP 装配
interfaces     REST DTO、核心与 /api/v1/compat/* 多协议 Controller、RequestCorrelationFilter、RFC 7807 ExceptionHandler
voice          独立 LiveKit 实时语音层（DemoVoiceV1Controller、VoiceSessionManager、JaVoiceLlmBridge、VoiceRoomGateway、SpokenTextSanitizer）
```

所有人工维护的 Java 文件保留 SPDX Apache-2.0 标识和 `@author kongweiguang`。
