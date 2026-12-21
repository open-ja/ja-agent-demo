# Ja Agent Demo

`ja-agent-demo` 是 `io.github.kongweiguang:ja-agent-*` 的独立参考应用：后端使用 Java 21、Spring Boot 3.5 和真实 Ja Agent Runtime，前端使用 Vite。它演示持久化 Tree Session、可恢复 SSE、并行工具、Skill、MCP 健康目录、运行中 Steer/Follow-up/Abort、Compaction，以及 OpenAI / Anthropic / DeepSeek 兼容 Provider 的热切换。

- 后端：`backend/`，独立 Maven 工程，根包 `io.github.kongweiguang.ja.demo`
- 前端：`frontend/`，独立前端工程；后端不修改该目录
- 许可证：Apache-2.0

## 快速启动（本机 Magpie 零配置）

先决条件：JDK 21、Maven 3.9+，以及本机已运行 Pi/Magpie。默认后端访问：

```text
http://127.0.0.1:3425/v1
model: auto/deepseek-v4.1-flash
api: openai-completions
thinking-level: HIGH
```

在仓库根目录执行：

```powershell
$env:JAVA_HOME = 'C:\Users\24052\.jdks\liberica-21.0.7'
$env:PATH = "$env:JAVA_HOME\bin;$env:PATH"
mvn -f backend/pom.xml spring-boot:run
```

另一个终端启动前端（按 `frontend/package.json` 的 `packageManager` 使用 pnpm 10.33.0）：

```powershell
Set-Location frontend
pnpm install --frozen-lockfile
pnpm dev -- --host 127.0.0.1
```

Vite 开发地址为 `http://localhost:5173` 或 `http://127.0.0.1:5173`，后端默认为 `http://127.0.0.1:8088`。后端已允许这两个开发源及 `Last-Event-ID`、`X-Request-Id` 请求头。

默认使用文件 H2：`jdbc:h2:file:./data/ja-demo;AUTO_SERVER=TRUE;MODE=PostgreSQL`。工作目录不同会改变相对目录；生产建议显式设置绝对 JDBC URL。重启后会话与分支历史保留。

## 密钥解析与安全边界

后端**不把 API Key 写入源码、YAML、测试或日志**。实时 Provider 按以下顺序解析：

1. 前端通过 `PUT /api/v1/config` 提交的 `apiKey`，只保存在进程内存，并与当前 credential route 绑定；
2. 环境变量 `JA_LLM_API_KEY`、`MAGPIE_API_KEY`、`OPENAI_API_KEY`（也支持对应 Provider 的 `ANTHROPIC_API_KEY` / `DEEPSEEK_API_KEY`）；
3. 仅当 `ja.demo.read-local-pi-auth=true`、当前 provider 为 `magpie` 且 endpoint 主机为 `127.0.0.1` / `localhost` / `::1` 时，运行期只读解析 `~/.pi/agent/models.json` 中本地 `magpie` provider 的 `apiKey`。

默认开发配置开启第 3 项，因此本机可零配置连接 Magpie；`prod` profile 强制关闭。该文件绝不落盘到应用数据目录、绝不写日志、绝不返回前端。配置响应只包含 `hasApiKey`、`apiKeySource`（`manual` / `env` / `local-pi` / `none`）和固定脱敏掩码，`apiKey` 是 write-only 字段。`clearApiKey=true` 只清除内存中的手工密钥，不会修改环境或 Pi 文件。

生产应通过 secret manager 注入 `JA_LLM_API_KEY`，不要把真实密钥放入命令历史、镜像或配置仓库。

## 配置热切换

`GET /api/v1/config` 读取脱敏配置；`PUT /api/v1/config` 局部更新。支持：

- `mode`: `live` / `demo`
- `api`: `openai-completions` / `openai-responses` / `anthropic-messages` / `demo-sim`
- `provider`、`model`、`endpoint`、`thinkingLevel`、`systemPrompt`
- `toolExecutionMode`: `PARALLEL` / `SEQUENTIAL`
- `maxTurns`: 1–100

`endpoint` 可填写 Base URL（如 `http://127.0.0.1:3425/v1`）或完整协议 URL；公开配置保留用户填写的 Base URL，内部按 API 类型补全 `/chat/completions`、`/responses` 或 `/messages`。配置变更在存在活动 Run 时返回 `409`，新 Runtime 与旧 Runtime 共用同一个 JDBC `SessionStore`，不会重写历史。

`POST /api/v1/config/test` 向当前 Provider 发送极短探测请求，返回实测延迟、模型、截断回复或安全错误；`demo` 模式无需网络即可返回就绪结果。

常用环境变量：

| 变量 | 默认值 |
| --- | --- |
| `JA_DEMO_PORT` | `8088` |
| `JA_DEMO_MODE` | `live` |
| `JA_LLM_PROVIDER` | `magpie` |
| `JA_LLM_API` | `openai-completions` |
| `JA_LLM_MODEL` | `auto/deepseek-v4.1-flash` |
| `JA_LLM_BASE_URL` | `http://127.0.0.1:3425/v1` |
| `JA_LLM_THINKING_LEVEL` | `HIGH` |
| `JA_DEMO_READ_LOCAL_PI_AUTH` | `true`（prod 为 `false`）|
| `JA_DEMO_DB_URL` | 本机文件 H2；prod 为 PostgreSQL |

无网或 CI 可启动时设置 `JA_DEMO_MODE=demo`，或通过配置接口切换到 `demo`。内置 `demo-sim` 提供流式思考、真实工具闭环、并行调用、进度更新、Steer 和取消演示，不需要密钥。

## REST + SSE 契约

统一前缀 `/api/v1`：

- `GET /health`、`GET /config`、`PUT /config`、`POST /config/test`
- `GET /capabilities`、`GET /skills/{name}`
- `GET /sessions`、`POST /sessions`、`GET/PATCH/DELETE /sessions/{sessionId}`
- `GET /sessions/{sessionId}/tree`
- `POST /sessions/{sessionId}/branch`、`POST /sessions/{sessionId}/compact`
- `POST /sessions/{sessionId}/runs` 返回 `202`
- `GET /runs/{runId}/events` 返回 `text/event-stream`，支持 `Last-Event-ID` 和 `afterSequence`
- `POST /runs/{runId}/steer`、`/follow-up`、`/abort`

错误统一为 RFC 7807 `application/problem+json`，包含 `code`、`requestId`、`retryable`，不返回堆栈或密钥。Actuator 暴露 `/actuator/health`、`/actuator/info`、`/actuator/metrics`。

## 内置工具与 Skills

- 只读且并发安全：`system_time`、`server_metrics`、`calculator`、`knowledge_search`
- 非只读、串行：`batch_diagnostic_job`，约 2.5 秒，每 500ms 通过 `ToolUpdateSink` 推送进度并响应取消
- Skills：`incident-triage`、`java-backend-review`，正文通过 `GET /api/v1/skills/{name}` 按需读取

计算器是限定四则运算、括号和十进制数字的递归下降解析器，不使用脚本引擎。`AuditMiddleware` 通过 Micrometer 记录 Model/Tool 耗时与 Token 计数，指标 tag 不使用 Run ID，避免无界基数。

## 测试与生产打包

离线测试使用 `demo` 模式、H2 内存库和 `MockWebServer`，不访问真实 LLM：

```powershell
$env:JAVA_HOME = 'C:\Users\24052\.jdks\liberica-21.0.7'
$env:PATH = "$env:JAVA_HOME\bin;$env:PATH"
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
domain       Ja 的 Session / Run / Tool / Middleware 领域接口与不可变值对象
application  RuntimeConfig、RuntimeManager、CredentialResolver、ConnectionTester
infrastructure DemoSimulatedProvider、@JaTool 工具、AuditMiddleware、JDBC/Skills/MCP 装配
interfaces   REST DTO、Controller、RequestCorrelationFilter、RFC 7807 ExceptionHandler
```

所有人工维护的 Java 文件保留 SPDX Apache-2.0 标识和 `@author kongweiguang`。
