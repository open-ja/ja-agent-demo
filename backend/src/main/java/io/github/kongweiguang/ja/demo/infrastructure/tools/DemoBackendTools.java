/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.infrastructure.tools;

import io.github.kongweiguang.ja.agent.run.RunKey;
import io.github.kongweiguang.ja.agent.session.SessionKey;
import io.github.kongweiguang.ja.agent.tool.JaParam;
import io.github.kongweiguang.ja.agent.tool.JaTool;
import io.github.kongweiguang.ja.agent.tool.ReplayPolicy;
import io.github.kongweiguang.ja.agent.tool.ToolCallContext;
import io.github.kongweiguang.ja.agent.tool.ToolOutcomeUnknownException;
import io.github.kongweiguang.ja.agent.tool.ToolResult;
import io.github.kongweiguang.ja.agent.tool.ToolUpdateSink;
import io.github.kongweiguang.ja.ai.error.JaException;
import io.github.kongweiguang.ja.ai.json.JsonNumber;
import io.github.kongweiguang.ja.ai.json.JsonObject;
import io.github.kongweiguang.ja.ai.json.JsonString;
import io.github.kongweiguang.ja.ai.json.JsonValue;
import io.github.kongweiguang.ja.ai.model.TextContent;
import io.github.kongweiguang.ja.ai.stream.CancellationToken;
import io.github.kongweiguang.ja.demo.domain.tool.ArithmeticExpression;
import java.lang.management.GarbageCollectorMXBean;
import java.lang.management.ManagementFactory;
import java.lang.management.MemoryMXBean;
import java.lang.management.OperatingSystemMXBean;
import java.lang.management.ThreadMXBean;
import java.math.BigDecimal;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZonedDateTime;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.core.env.Environment;
import org.springframework.stereotype.Component;

/**
 * Real backend tools discovered by the Starter's {@code JaToolBeanScanner}.
 *
 * <p>All methods rely only on JDK and Ja 1.0 domain APIs. {@link #refundOrder} writes directly to
 * {@link DemoRefundLedger} keyed by {@code (SessionKey, executionKey)}, and supports a strictly
 * opt-in, single-shot {@code OUTCOME_UNKNOWN} drill armed either per {@link RunKey} or via a
 * pending per-{@link SessionKey} slot promoted atomically to the started {@link RunKey} so
 * background execution can never race ahead of arming: after committing the real ledger voucher,
 * it throws {@link ToolOutcomeUnknownException} so {@code ToolBatchExecutor} genuinely transitions
 * the run and tool intent into {@code OUTCOME_UNKNOWN} without deleting the persisted business
 * voucher.
 *
 * @author kongweiguang
 */
@Component
public class DemoBackendTools {
    private static final Logger LOGGER = LoggerFactory.getLogger(DemoBackendTools.class);
    private static final int BATCH_STEPS = 5;
    private static final long BATCH_STEP_MILLIS = 500L;
    private final boolean virtualThreadsEnabled;
    private final DemoRefundLedger refundLedger;
    private final Object drillLock = new Object();
    private final Set<RunKey> armedOutcomeUnknownDrills = ConcurrentHashMap.newKeySet();
    private final Set<SessionKey> pendingOutcomeUnknownSessionDrills = ConcurrentHashMap.newKeySet();

    private static final List<KnowledgeEntry> KNOWLEDGE = List.of(
            new KnowledgeEntry(
                    "ja-runtime",
                    "Ja 1.0 Agent Runtime",
                    "AgentRuntime 是不可变组合根，统一承载 RunEngine 六阶段状态机、RunProfile、ExtensionSnapshot、EventDelivery 与 AgentStore。",
                    "architecture runtime session store agent 1.0"),
            new KnowledgeEntry(
                    "ja-jdbc",
                    "JDBC 10 表会话持久化",
                    "JdbcAgentSchema.install 幂等安装全新 10 表 Schema，JdbcAgentStore 通过单事务 RunCommit 原子提交 Session/Run/Checkpoint/ToolIntent/Suspension/Journal。",
                    "jdbc h2 postgresql persistence transaction branch checkpoint intent"),
            new KnowledgeEntry(
                    "ja-suspension",
                    "统一 Suspension 机制",
                    "审批（APPROVAL）、交互式输入（USER_INPUT / ask_user）与子任务等待（CHILD_WAIT）共用一套 SuspensionBatch 与 CAS 乐观锁状态机。",
                    "suspension approval ask_user input child wait cas"),
            new KnowledgeEntry(
                    "ja-skills",
                    "Skills 延迟加载",
                    "SkillsExtension 使用不可变 ExtensionSnapshot 暴露名称和描述，完整 SKILL.md 通过 read_skill 按需加载。",
                    "skills skill read_skill prompt context"),
            new KnowledgeEntry(
                    "ja-mcp",
                    "MCP 动态扩展",
                    "McpExtension 通过版本化快照将远程工具适配为 AgentTool，单个服务离线不会阻塞其他服务。",
                    "mcp remote tool extension http stdio"),
            new KnowledgeEntry(
                    "ja-protocol",
                    "OkHttp / Jackson 协议层",
                    "OkHttpTransport 管理可取消流式 HTTP，原生支持 OpenAI Completions/Responses、Anthropic Messages 与 Google Gemini。",
                    "okhttp jackson protocol http sse gemini reasoning tool_calls usage"),
            new KnowledgeEntry(
                    "java-virtual-threads",
                    "Java 21 虚拟线程",
                    "虚拟线程适合阻塞 I/O 与多会话并发，但仍需通过 ExecutionAdmissionPolicy 限制并发并响应 CancellationToken。",
                    "java21 virtual thread concurrency cancellation"),
            new KnowledgeEntry(
                    "ops-observability",
                    "服务可观测性",
                    "Ja 1.0 Observability 输出低基数 Micrometer 指标、OTel gen_ai.* 语义与跨挂起/子任务的 Trace 传播。",
                    "ops metrics logging incident observability otel"));

    /** Creates a direct-use tool set with the demo's default virtual-thread setting. */
    public DemoBackendTools() {
        this(null, new DemoRefundLedger());
    }

    /** Captures the Spring virtual-thread setting for truthful diagnostics. */
    public DemoBackendTools(Environment environment) {
        this(environment, new DemoRefundLedger());
    }

    /** Captures the Spring virtual-thread setting and the shared refund ledger. */
    @Autowired
    public DemoBackendTools(Environment environment, DemoRefundLedger refundLedger) {
        this.refundLedger = refundLedger == null ? new DemoRefundLedger() : refundLedger;
        virtualThreadsEnabled = environment == null
                || environment.getProperty("spring.threads.virtual.enabled", Boolean.class, true);
    }

    /** Arms a single-shot controlled OUTCOME_UNKNOWN drill for exactly one run identity. */
    public void armOutcomeUnknownDrill(RunKey runKey) {
        if (runKey != null) {
            synchronized (drillLock) {
                armedOutcomeUnknownDrills.add(runKey);
            }
        }
    }

    /**
     * Arms a pending single-shot drill keyed by {@link SessionKey} before {@code session.start}
     * dispatches background execution, closing the start-vs-arm race window.
     */
    public void armOutcomeUnknownDrillForSession(SessionKey sessionKey) {
        if (sessionKey != null) {
            synchronized (drillLock) {
                pendingOutcomeUnknownSessionDrills.add(sessionKey);
            }
        }
    }

    /**
     * Atomically transfers a pending session-level drill onto the concrete {@link RunKey} once
     * {@code session.start} returns; if {@link #refundOrder} already consumed the pending slot,
     * this is a no-op.
     */
    public boolean promoteSessionDrillToRun(SessionKey sessionKey, RunKey runKey) {
        if (sessionKey == null || runKey == null) {
            return false;
        }
        synchronized (drillLock) {
            if (pendingOutcomeUnknownSessionDrills.remove(sessionKey)) {
                armedOutcomeUnknownDrills.add(runKey);
                return true;
            }
            return false;
        }
    }

    /** Clears any unused drill flag when a run terminates or its session is deleted. */
    public void clearOutcomeUnknownDrill(RunKey runKey) {
        if (runKey != null) {
            synchronized (drillLock) {
                armedOutcomeUnknownDrills.remove(runKey);
            }
        }
    }

    /** Clears any pending session-level drill when run start fails or finishes. */
    public void clearOutcomeUnknownDrillForSession(SessionKey sessionKey) {
        if (sessionKey != null) {
            synchronized (drillLock) {
                pendingOutcomeUnknownSessionDrills.remove(sessionKey);
            }
        }
    }

    /**
     * Clears all armed and pending drill flags for a deleted session partition.
     *
     * <p>Matched by full {@link SessionKey} so two tenants or users sharing the same {@code
     * sessionId} can never wipe each other's drill state.
     */
    public void clearSessionDrills(SessionKey sessionKey) {
        if (sessionKey != null) {
            synchronized (drillLock) {
                armedOutcomeUnknownDrills.removeIf(key -> sessionKey.equals(key.sessionKey()));
                pendingOutcomeUnknownSessionDrills.remove(sessionKey);
            }
        }
    }

    /** Returns whether the given run currently has the controlled drill armed. */
    public boolean isOutcomeUnknownDrillArmed(RunKey runKey) {
        if (runKey == null) {
            return false;
        }
        synchronized (drillLock) {
            return armedOutcomeUnknownDrills.contains(runKey);
        }
    }

    /** Consumes either the run-scoped drill flag or its pre-start pending session slot once. */
    private boolean consumeOutcomeUnknownDrill(ToolCallContext context) {
        if (context == null) {
            return false;
        }
        synchronized (drillLock) {
            boolean runArmed = armedOutcomeUnknownDrills.remove(context.runKey());
            boolean sessionArmed = pendingOutcomeUnknownSessionDrills.remove(context.sessionKey());
            return runArmed || sessionArmed;
        }
    }

    /** Returns real clock and JVM information without reading external state. */
    @JaTool(
            name = "system_time",
            description = "Get the current server UTC/local time, JVM uptime, and Java runtime version.",
            readOnly = true,
            concurrencySafe = true,
            replayPolicy = ReplayPolicy.SAFE)
    public Map<String, Object> systemTime() {
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("utc", Instant.now().toString());
        result.put("local", ZonedDateTime.now().toString());
        result.put("zoneId", ZoneId.systemDefault().getId());
        result.put("jvmUptimeMillis", ManagementFactory.getRuntimeMXBean().getUptime());
        result.put("uptimeMillis", ManagementFactory.getRuntimeMXBean().getUptime());
        result.put("jvmStartTime", Instant.ofEpochMilli(ManagementFactory.getRuntimeMXBean().getStartTime()).toString());
        result.put("javaVersion", System.getProperty("java.version", "unknown"));
        result.put("javaRuntimeVersion", System.getProperty("java.runtime.version", "unknown"));
        result.put("javaVendor", System.getProperty("java.vendor", "unknown"));
        result.put("javaVmName", System.getProperty("java.vm.name", "unknown"));
        result.put("osName", System.getProperty("os.name", "unknown"));
        result.put("osVersion", System.getProperty("os.version", "unknown"));
        return result;
    }

    /**
     * Evaluates a bounded arithmetic expression using a recursive-descent parser.
     *
     * <p>Exposed as {@code calculate} to align with profile allowlists and observability tags while
     * rejecting any script or reflection evaluation.
     */
    @JaTool(
            name = "calculate",
            description = "Safely evaluate a decimal arithmetic expression containing +, -, *, / and parentheses.",
            readOnly = true,
            concurrencySafe = true,
            replayPolicy = ReplayPolicy.SAFE)
    public Map<String, Object> calculator(
            @JaParam(description = "Arithmetic expression, for example (10 + 5) * 2 / 3") String expression) {
        BigDecimal value = ArithmeticExpression.evaluate(expression);
        BigDecimal normalized = value.stripTrailingZeros();
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("expression", expression.trim());
        result.put("result", normalized);
        result.put("formatted", normalized.toPlainString());
        return result;
    }

    /** Returns live JVM memory, processor, and thread diagnostics for incident demonstrations. */
    @JaTool(
            name = "server_metrics",
            description = "Read live JVM heap/non-heap memory, CPU processors, thread counts, and virtual-thread capability.",
            readOnly = true,
            concurrencySafe = true,
            replayPolicy = ReplayPolicy.SAFE)
    public Map<String, Object> serverMetrics() {
        MemoryMXBean memory = ManagementFactory.getMemoryMXBean();
        ThreadMXBean threads = ManagementFactory.getThreadMXBean();
        Runtime runtime = Runtime.getRuntime();
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("timestamp", Instant.now().toString());
        result.put("heapUsedBytes", memory.getHeapMemoryUsage().getUsed());
        result.put("heapCommittedBytes", memory.getHeapMemoryUsage().getCommitted());
        result.put("heapMaxBytes", memory.getHeapMemoryUsage().getMax());
        result.put("nonHeapUsedBytes", memory.getNonHeapMemoryUsage().getUsed());
        result.put("availableProcessors", runtime.availableProcessors());
        long gcCount = ManagementFactory.getGarbageCollectorMXBeans().stream()
                .mapToLong(GarbageCollectorMXBean::getCollectionCount)
                .filter(value -> value >= 0)
                .sum();
        long gcTimeMillis = ManagementFactory.getGarbageCollectorMXBeans().stream()
                .mapToLong(GarbageCollectorMXBean::getCollectionTime)
                .filter(value -> value >= 0)
                .sum();
        result.put("gcCollectionCount", gcCount);
        result.put("gcCollectionTimeMillis", gcTimeMillis);
        OperatingSystemMXBean operatingSystem = ManagementFactory.getOperatingSystemMXBean();
        if (operatingSystem instanceof com.sun.management.OperatingSystemMXBean extended) {
            result.put("systemLoadAverage", operatingSystem.getSystemLoadAverage());
            result.put("systemCpuLoad", extended.getCpuLoad());
            result.put("processCpuLoad", extended.getProcessCpuLoad());
            result.put("systemTotalMemoryBytes", extended.getTotalMemorySize());
            result.put("systemFreeMemoryBytes", extended.getFreeMemorySize());
        }
        result.put("activeThreads", threads.getThreadCount());
        result.put("daemonThreads", threads.getDaemonThreadCount());
        result.put("peakThreads", threads.getPeakThreadCount());
        result.put("virtualThreadApiAvailable", virtualThreadApiAvailable());
        result.put("virtualThreadsEnabled", virtualThreadsEnabled);
        result.put("virtualThreadStatus", virtualThreadsEnabled ? "ENABLED" : "DISABLED");
        result.put("jvmUptimeMillis", ManagementFactory.getRuntimeMXBean().getUptime());
        return result;
    }

    /** Searches the built-in Ja 1.0 architecture and operations knowledge base. */
    @JaTool(
            name = "knowledge_search",
            description = "Search built-in Ja 1.0 runtime, JDBC 10-table store, Suspension, Skills, MCP, and observability knowledge.",
            readOnly = true,
            concurrencySafe = true,
            replayPolicy = ReplayPolicy.SAFE)
    public Map<String, Object> knowledgeSearch(
            @JaParam(description = "Natural-language query or keywords to search") String query) {
        if (query == null || query.isBlank()) {
            throw JaException.invalidArgument("query must not be blank");
        }
        String normalized = query.toLowerCase(Locale.ROOT).trim();
        List<String> terms = List.of(normalized.split("[^a-zA-Z0-9\\u4e00-\\u9fff]+")).stream()
                .filter(term -> !term.isBlank())
                .toList();
        List<ScoredKnowledge> matches = new ArrayList<>();
        for (KnowledgeEntry entry : KNOWLEDGE) {
            String haystack = (entry.title() + " " + entry.body() + " " + entry.keywords())
                    .toLowerCase(Locale.ROOT);
            int score = 0;
            if (haystack.contains(normalized)) {
                score += 8;
            }
            for (String term : terms) {
                if (term.length() > 1 && haystack.contains(term)) {
                    score += 2;
                }
            }
            if (score > 0) {
                matches.add(new ScoredKnowledge(entry, score));
            }
        }
        if (matches.isEmpty()) {
            matches.add(new ScoredKnowledge(KNOWLEDGE.getFirst(), 0));
            matches.add(new ScoredKnowledge(KNOWLEDGE.get(1), 0));
        }
        List<Map<String, String>> results = matches.stream()
                .sorted(Comparator.comparingInt(ScoredKnowledge::score).reversed())
                .limit(5)
                .map(ScoredKnowledge::entry)
                .map(entry -> {
                    Map<String, String> item = new LinkedHashMap<>();
                    item.put("id", entry.id());
                    item.put("title", entry.title());
                    item.put("content", entry.body());
                    return item;
                })
                .toList();
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("query", query.trim());
        result.put("count", results.size());
        result.put("results", results);
        return result;
    }

    /** Preserves the direct Java calling convention for isolated non-runtime tool tests. */
    public Map<String, Object> queryOrder(String orderId) {
        return queryOrder(orderId, null);
    }

    /**
     * Returns deterministic order details for the flagship order-refund analysis workflow.
     *
     * <p>Deterministic output guarantees reproducible approval summaries, child risk reviews, and
     * reconciliation tests without relying on an external order database. Refund counts are
     * strictly scoped by {@link ToolCallContext#sessionKey()} so cross-user ledger activity is
     * never leaked to the model.
     */
    @JaTool(
            name = "query_order",
            description = "Query deterministic order details, payment amount, fulfillment status, and refund eligibility.",
            readOnly = true,
            concurrencySafe = true,
            replayPolicy = ReplayPolicy.SAFE)
    public Map<String, Object> queryOrder(
            @JaParam(description = "Order identifier such as ORD-20261221-1024") String orderId,
            ToolCallContext context) {
        if (orderId == null || orderId.isBlank()) {
            throw JaException.invalidArgument("orderId must not be blank");
        }
        String normalized = orderId.strip();
        SessionKey scope = context != null ? context.sessionKey() : SessionKey.of("direct");
        int existingRefundCount = refundLedger.countForOrder(scope, normalized);
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("orderId", normalized);
        result.put("currency", "CNY");
        if ("ORD-20261221-1024".equals(normalized) || "ORD-1024".equals(normalized)) {
            result.put("status", "PAID");
            result.put("amount", "128.00");
            result.put("paymentMethod", "ORIGINAL_PAYMENT");
            result.put("sku", "SKU-1024");
            result.put("customerTier", "GOLD");
            result.put("delivered", true);
            result.put("refundable", true);
            result.put("riskLevel", "LOW");
            result.put("existingRefundCount", existingRefundCount);
            return result;
        }
        if ("ORD-1025".equals(normalized)) {
            result.put("status", "PAID");
            result.put("amount", "68.00");
            result.put("paymentMethod", "ORIGINAL_PAYMENT");
            result.put("sku", "SKU-1025");
            result.put("customerTier", "STANDARD");
            result.put("delivered", false);
            result.put("refundable", true);
            result.put("riskLevel", "MEDIUM");
            result.put("existingRefundCount", existingRefundCount);
            return result;
        }
        int hash = Math.floorMod(normalized.hashCode(), 500);
        BigDecimal amount = new BigDecimal(50 + hash).setScale(2);
        result.put("status", "PAID");
        result.put("amount", amount.toPlainString());
        result.put("paymentMethod", "ORIGINAL_PAYMENT");
        result.put("sku", "SKU-" + (1000 + hash));
        result.put("customerTier", hash % 2 == 0 ? "GOLD" : "STANDARD");
        result.put("delivered", hash % 3 != 0);
        result.put("refundable", true);
        result.put("riskLevel", amount.compareTo(new BigDecimal("300.00")) > 0 ? "HIGH" : "LOW");
        result.put("existingRefundCount", existingRefundCount);
        return result;
    }

    /** Returns deterministic warehouse inventory and fulfillment status for one order. */
    @JaTool(
            name = "check_inventory",
            description = "Check warehouse inventory and fulfillment status for an order.",
            readOnly = true,
            concurrencySafe = true,
            replayPolicy = ReplayPolicy.SAFE)
    public Map<String, Object> checkInventory(
            @JaParam(description = "Order identifier") String orderId) {
        if (orderId == null || orderId.isBlank()) {
            throw JaException.invalidArgument("orderId must not be blank");
        }
        String normalized = orderId.strip();
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("orderId", normalized);
        result.put("source", "demo-warehouse");
        if ("ORD-1024".equals(normalized) || "ORD-20261221-1024".equals(normalized)) {
            result.put("sku", "SKU-1024");
            result.put("warehouse", "WH-A");
            result.put("status", "IN_STOCK");
            result.put("onHand", 42);
            result.put("reserved", 2);
            result.put("available", 40);
            result.put("fulfillmentStatus", "READY_TO_SHIP");
            result.put("backorder", false);
            return result;
        }
        if ("ORD-1025".equals(normalized)) {
            result.put("sku", "SKU-1025");
            result.put("warehouse", "WH-B");
            result.put("status", "IN_STOCK");
            result.put("onHand", 7);
            result.put("reserved", 1);
            result.put("available", 6);
            result.put("fulfillmentStatus", "PACKING");
            result.put("backorder", false);
            return result;
        }
        int hash = normalized.hashCode();
        int onHand = 10 + Math.floorMod(hash, 90);
        int reserved = Math.floorMod(hash >>> 3, Math.min(6, onHand));
        int available = onHand - reserved;
        String status = available == 0 ? "OUT_OF_STOCK" : available <= 5 ? "LOW_STOCK" : "IN_STOCK";
        String fulfillmentStatus = available == 0
                ? "BACKORDER"
                : Math.floorMod(hash, 3) == 0 ? "PACKING" : "READY_TO_SHIP";
        result.put("sku", "SKU-" + (1000 + Math.floorMod(hash, 9000)));
        result.put("warehouse", "WH-" + (char) ('A' + Math.floorMod(hash, 4)));
        result.put("status", status);
        result.put("onHand", onHand);
        result.put("reserved", reserved);
        result.put("available", available);
        result.put("fulfillmentStatus", fulfillmentStatus);
        result.put("backorder", available == 0);
        return result;
    }

    /** Runs a cancellable five-step batch job emitting progressive updates via {@link ToolUpdateSink}. */
    @JaTool(
            name = "batch_diagnostic_job",
            description = "Run an observable five-step diagnostic job with progressive updates and cooperative cancellation.",
            readOnly = true,
            concurrencySafe = false,
            replayPolicy = ReplayPolicy.SAFE)
    public ToolResult batchDiagnosticJob(
            @JaParam(description = "Optional display name for the batch job", required = false) String task,
            CancellationToken cancellation,
            ToolUpdateSink updates) {
        String jobName = task == null || task.isBlank() ? "demo-batch" : task.trim();
        if (jobName.length() > 80) {
            throw JaException.invalidArgument("task must be at most 80 characters");
        }
        long started = System.nanoTime();
        cancellation.throwIfCancelled();
        updates.onUpdate(progress(jobName, 0, "queued"));
        for (int step = 1; step <= BATCH_STEPS; step++) {
            awaitStep(cancellation);
            cancellation.throwIfCancelled();
            int percentage = step * 100 / BATCH_STEPS;
            String phase = step == BATCH_STEPS ? "completed" : "running";
            updates.onUpdate(progress(jobName, percentage, phase));
        }
        long elapsedMillis = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started);
        JsonObject details = JsonObject.builder()
                .put("task", jobName)
                .put("progress", 100)
                .put("step", BATCH_STEPS)
                .put("totalSteps", BATCH_STEPS)
                .put("status", "completed")
                .put("elapsedMillis", elapsedMillis)
                .build();
        return ToolResult.of(
                List.of(TextContent.of("Batch job '" + jobName + "' completed all " + BATCH_STEPS + " steps.")),
                details,
                false);
    }

    /**
     * Generates a realistic structured multi-line server diagnostic log exceeding demo offload
     * thresholds so {@code OffloadingToolOutputProjector} offloads it to {@code ToolOutputStore}.
     */
    @JaTool(
            name = "generate_large_report",
            description = "Generate a detailed structured server diagnostic log report (~120 lines) to demonstrate large tool output offloading and paged retrieval.",
            readOnly = true,
            concurrencySafe = true,
            replayPolicy = ReplayPolicy.SAFE)
    public ToolResult generateLargeReport(
            @JaParam(description = "Optional line count (40 to 300, defaults to 120)", required = false)
            Integer lines) {
        int totalLines = lines == null ? 120 : Math.max(40, Math.min(lines, 300));
        Instant baseTime = Instant.now();
        String[] components = {"order-api", "payment-gateway", "inventory-sync", "jdbc-pool", "sse-bridge"};
        String[] levels = {"INFO", "INFO", "INFO", "WARN", "ERROR"};
        StringBuilder report = new StringBuilder(totalLines * 96);
        report.append("# Ja Server Diagnostic Report (lines=").append(totalLines)
                .append(", generatedAt=").append(baseTime).append(")\n");
        for (int line = 1; line <= totalLines - 2; line++) {
            String component = components[line % components.length];
            String level = line % 17 == 0 ? "ERROR" : line % 7 == 0 ? "WARN" : levels[line % 3];
            String message = switch (level) {
                case "ERROR" -> "downstream timeout observed waiting on connection lease (waitMs=" + (450 + line) + ")";
                case "WARN" -> "retry backoff scheduled for idempotent request batch (attempt=" + ((line % 3) + 1) + ")";
                default -> "processed request batch cleanly (latencyMs=" + (12 + (line % 35)) + ", queueDepth=" + (line % 6) + ")";
            };
            report.append(String.format(
                    "%s %-5s [%s] req-%04d - %s%n",
                    baseTime.minusSeconds((totalLines - line) * 2L),
                    level,
                    component,
                    line,
                    message));
        }
        report.append("# End of diagnostic report\n");
        JsonObject details = JsonObject.builder()
                .put("lineCount", totalLines)
                .put("format", "structured-diagnostic-log")
                .build();
        return ToolResult.of(List.of(TextContent.of(report.toString().stripTrailing())), details, false);
    }

    /** Preserves the direct Java calling convention for isolated non-runtime tool tests. */
    public Map<String, Object> refundOrder(String orderId, BigDecimal amount, String reason) {
        return refundOrder(orderId, amount, reason, null, null);
    }

    /** Preserves the 4-argument direct Java calling convention for callers without {@code refundMethod}. */
    public Map<String, Object> refundOrder(
            String orderId, BigDecimal amount, String reason, ToolCallContext context) {
        return refundOrder(orderId, amount, reason, null, context);
    }

    /**
     * Records one approved customer refund in {@link DemoRefundLedger} keyed by the stable
     * {@code ToolCallContext.executionKey()}.
     *
     * <p>When the controlled {@code OUTCOME_UNKNOWN} drill is armed for {@code context.runKey()},
     * this method commits the real ledger row ONCE, disarms the drill, and then throws
     * {@link ToolOutcomeUnknownException} so Ja 1.0's {@code ToolBatchExecutor} genuinely
     * transitions the intent and run to {@code OUTCOME_UNKNOWN} with a real voucher ready for
     * reconciliation.
     *
     * <p>Secondary read-only count queries run after the ledger commit inside defensive {@code
     * try/catch} blocks so transient read failures can never turn an already-committed refund into
     * a failed tool call. All counts returned to the model remain strictly scoped to the caller's
     * {@link SessionKey}.
     */
    @JaTool(
            name = "refund_order",
            description = "Issue a customer refund for a verified order; requires explicit human approval.",
            readOnly = false,
            concurrencySafe = false,
            requiresApproval = true,
            replayPolicy = ReplayPolicy.NEVER)
    public Map<String, Object> refundOrder(
            @JaParam(description = "Order identifier such as ORD-20261221-1024") String orderId,
            @JaParam(description = "Refund amount in CNY, at most 2 decimal places") BigDecimal amount,
            @JaParam(description = "Refund reason") String reason,
            @JaParam(
                    description = "Optional refund method: ORIGINAL_PAYMENT or STORE_CREDIT",
                    required = false)
            String refundMethod,
            ToolCallContext context) {
        if (orderId == null || orderId.isBlank()) {
            throw JaException.invalidArgument("orderId must not be blank");
        }
        BigDecimal normalizedAmount = DemoRefundLedger.validateAndNormalizeAmount(amount);
        if (reason == null || reason.isBlank()) {
            throw JaException.invalidArgument("reason must not be blank");
        }
        String normalizedMethod = normalizeRefundMethod(refundMethod);
        DemoRefundLedger.RefundRecord record = context == null
                ? refundLedger.record(orderId, normalizedAmount, reason, normalizedMethod)
                : refundLedger.record(
                        context.sessionKey(),
                        context.executionKey(),
                        context.toolCallId(),
                        orderId,
                        normalizedAmount,
                        reason,
                        normalizedMethod);
        if (consumeOutcomeUnknownDrill(context)) {
            // Simulate an unknown outcome after the real ledger side effect committed so
            // ToolBatchExecutor moves this non-SAFE intent and its parent run into OUTCOME_UNKNOWN.
            throw new ToolOutcomeUnknownException(
                    "Simulated post-side-effect crash after committing refund voucher "
                            + record.refundId());
        }
        SessionKey scope = context != null
                ? context.sessionKey()
                : new SessionKey(record.tenantId(), record.userId(), record.sessionId());
        int orderCount = safeOrderCount(scope, record.orderId());
        int sessionCount = safeSessionCount(scope);
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("status", "REFUNDED");
        result.put("orderId", record.orderId());
        result.put("amount", record.amount().toPlainString());
        result.put("reason", record.reason());
        if (normalizedMethod != null) {
            result.put("refundMethod", record.refundMethod());
        }
        result.put("refundId", record.refundId());
        result.put("executionKey", record.executionKey());
        result.put("timestamp", record.timestamp().toString());
        result.put("ledgerCountForOrder", orderCount);
        result.put("sessionLedgerCount", sessionCount);
        result.put("message", "Refund recorded for order " + record.orderId()
                + " (CNY " + record.amount().toPlainString() + ")");
        return result;
    }

    /**
     * Validates optional {@code refundMethod} values while keeping omitted values {@code null} so
     * existing 3-argument refund callers omit the optional field from the tool response.
     */
    private static String normalizeRefundMethod(String refundMethod) {
        if (refundMethod == null || refundMethod.isBlank()) {
            return null;
        }
        return DemoRefundLedger.normalizeRefundMethod(refundMethod);
    }

    /** Isolates post-commit per-order count reads so failures never mask a committed refund. */
    private int safeOrderCount(SessionKey scope, String orderId) {
        try {
            return refundLedger.countForOrder(scope, orderId);
        } catch (RuntimeException error) {
            LOGGER.warn("Post-commit ledger order count failed for order {}: {}",
                    orderId, error.getClass().getSimpleName());
            return -1;
        }
    }

    /** Isolates post-commit per-session count reads so failures never mask a committed refund. */
    private int safeSessionCount(SessionKey scope) {
        try {
            return refundLedger.countForSession(scope);
        } catch (RuntimeException error) {
            LOGGER.warn("Post-commit ledger session count failed for session {}: {}",
                    scope.sessionId(), error.getClass().getSimpleName());
            return -1;
        }
    }

    /**
     * Parses an exact CNY refund amount from a raw tool-argument JSON value without going through
     * floating-point representation.
     */
    public static BigDecimal parseExactAmount(JsonValue value) {
        if (value == null) {
            return null;
        }
        if (value instanceof JsonNumber number) {
            return number.value();
        }
        if (value instanceof JsonString string) {
            String text = string.value();
            if (text == null || text.isBlank()) {
                return null;
            }
            try {
                return new BigDecimal(text.trim());
            } catch (NumberFormatException error) {
                throw JaException.invalidArgument("amount must be a numeric CNY value");
            }
        }
        return null;
    }

    /** Checks the JDK virtual-thread builder without spawning a thread. */
    private static boolean virtualThreadApiAvailable() {
        try {
            Thread.ofVirtual();
            return true;
        } catch (RuntimeException | LinkageError error) {
            return false;
        }
    }

    /** Builds one immutable progressive result with machine-readable progress fields. */
    private static ToolResult progress(String task, int percentage, String status) {
        JsonObject details = JsonObject.builder()
                .put("task", task)
                .put("progress", percentage)
                .put("step", percentage / (100 / BATCH_STEPS))
                .put("totalSteps", BATCH_STEPS)
                .put("status", status)
                .build();
        return ToolResult.of(
                List.of(TextContent.of("Batch job '" + task + "': " + percentage + "% (" + status + ")")),
                details,
                false);
    }

    /** Waits for one batch step while making cancellation immediately observable. */
    private static void awaitStep(CancellationToken cancellation) {
        CountDownLatch cancelled = new CountDownLatch(1);
        AutoCloseable registration = cancellation.onCancel(cancelled::countDown);
        try {
            cancelled.await(BATCH_STEP_MILLIS, TimeUnit.MILLISECONDS);
            cancellation.throwIfCancelled();
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw JaException.cancelled("Batch job was interrupted", error);
        } finally {
            closeRegistration(registration);
        }
    }

    /** Closes a cancellation callback without masking the batch outcome. */
    private static void closeRegistration(AutoCloseable registration) {
        try {
            registration.close();
        } catch (Exception ignored) {
            // The cancellation scope is already ending.
        }
    }

    /** Immutable knowledge-base record used only by the local search tool. */
    private record KnowledgeEntry(String id, String title, String body, String keywords) {
    }

    /** Search score and its associated immutable entry. */
    private record ScoredKnowledge(KnowledgeEntry entry, int score) {
    }
}
