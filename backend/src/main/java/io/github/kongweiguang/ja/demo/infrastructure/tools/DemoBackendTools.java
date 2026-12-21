/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.infrastructure.tools;

import io.github.kongweiguang.ja.ai.domain.error.JaException;
import io.github.kongweiguang.ja.ai.domain.json.JsonObject;
import io.github.kongweiguang.ja.ai.domain.model.TextContent;
import io.github.kongweiguang.ja.ai.domain.stream.CancellationToken;
import io.github.kongweiguang.ja.agent.domain.tool.JaParam;
import io.github.kongweiguang.ja.agent.domain.tool.JaTool;
import io.github.kongweiguang.ja.agent.domain.tool.ToolCallContext;
import io.github.kongweiguang.ja.agent.domain.tool.ToolResult;
import io.github.kongweiguang.ja.agent.domain.tool.ToolUpdateSink;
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
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.core.env.Environment;
import org.springframework.stereotype.Component;

/**
 * Small, real backend tools discovered by the Starter's {@code JaToolBeanScanner}.
 *
 * <p>The methods intentionally use only JDK and Ja domain APIs. In particular, the calculator is a
 * recursive-descent parser rather than a script engine, and the batch job exposes cooperative
 * cancellation plus progressive updates through the same ports as production tools.
 *
 * @author kongweiguang
 */
@Component
public class DemoBackendTools {
    private static final int BATCH_STEPS = 5;
    private static final long BATCH_STEP_MILLIS = 500L;
    private final boolean virtualThreadsEnabled;
    private final DemoRefundLedger refundLedger;

    private static final List<KnowledgeEntry> KNOWLEDGE = List.of(
            new KnowledgeEntry(
                    "ja-runtime",
                    "Ja Agent Runtime",
                    "AgentRuntime 是不可变组合根，AgentSession 串行执行运行，SessionStore 拥有版本化会话树；动态切换模型应复用同一个 Store。",
                    "architecture runtime session store agent"),
            new KnowledgeEntry(
                    "ja-jdbc",
                    "JDBC 会话持久化",
                    "JdbcSessionSchema.install 负责幂等建表，JdbcSessionStore 使用事务、乐观锁版本和 tip 指针保留全部分支历史。",
                    "jdbc h2 postgresql persistence transaction branch"),
            new KnowledgeEntry(
                    "ja-skills",
                    "Skills 延迟加载",
                    "SkillsExtension 只向模型注入名称和描述，完整 SKILL.md 通过 read_skill 按需读取，避免首轮上下文膨胀。",
                    "skills skill read_skill prompt context"),
            new KnowledgeEntry(
                    "ja-mcp",
                    "MCP 扩展",
                    "McpExtension 将 Streamable HTTP 远程工具适配为 AgentTool，单个服务不可用不会阻止其他健康服务。",
                    "mcp remote tool extension http"),
            new KnowledgeEntry(
                    "ja-protocol",
                    "OkHttp / Jackson 协议层",
                    "OkHttpTransport拥有可取消的流式HTTP边界，JacksonJsonCodec负责领域JSON；Provider统一reasoning_content、tool_calls与usage，业务层不依赖供应商类型。",
                    "okhttp jackson protocol http sse reasoning tool_calls usage"),
            new KnowledgeEntry(
                    "pi-dual-loop",
                    "Pi 双层循环",
                    "内层Steering在当前Run的模型与工具轮之间插队，外层Follow-up进入后续执行队列；二者不能混用，取消则协作终止当前工作。",
                    "pi dual loop steering followup queue run cancellation"),
            new KnowledgeEntry(
                    "ja-tree-session",
                    "Tree Session 分支历史",
                    "SessionEntry通过parentId和revision形成树，branch只切换tip指针，不删除旧分支；Compaction是追加的新边界而不是改写历史。",
                    "tree session branch parent revision tip compaction history"),
            new KnowledgeEntry(
                    "spring-starter",
                    "Spring Boot Starter 最佳实践",
                    "Starter使用条件化自动装配、ObjectProvider和JaToolBeanScanner开放扩展；应用应复用同一SessionStore，并在Runtime换代时保持会话历史不变。",
                    "spring boot starter autoconfiguration objectprovider jatoolbeanScanner runtime"),
            new KnowledgeEntry(
                    "java-virtual-threads",
                    "Java 21 虚拟线程",
                    "虚拟线程适合大量阻塞型任务，但仍需限制下游并发、数据库连接和外部调用，并显式响应 CancellationToken。",
                    "java21 virtual thread concurrency cancellation"),
            new KnowledgeEntry(
                    "ops-observability",
                    "服务可观测性",
                    "排查时同时采集延迟、错误率、队列、线程、JVM 内存和依赖指标，先定位首个异常再提出可回滚修复。",
                    "ops metrics logging incident observability"));

    /** Creates a direct-use tool set with the demo's default virtual-thread setting. */
    public DemoBackendTools() {
        this(null, new DemoRefundLedger());
    }

    /** Captures the actual Spring virtual-thread setting for truthful runtime diagnostics. */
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

    /** Returns real clock and JVM information without reading any external state. */
    @JaTool(
            name = "system_time",
            description = "Get the current server UTC/local time, JVM uptime, and Java runtime version.",
            readOnly = true,
            concurrencySafe = true)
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
     * Evaluates a bounded arithmetic expression with a hand-written recursive-descent parser.
     *
     * <p>Only decimal literals, parentheses, unary signs, and {@code + - * /} are accepted. No
     * scripting engine, reflection, or variable resolution is reachable from the expression.
     */
    @JaTool(
            name = "calculator",
            description = "Safely evaluate a decimal arithmetic expression containing +, -, *, / and parentheses.",
            readOnly = true,
            concurrencySafe = true)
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
            concurrencySafe = true)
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

    /** Checks the JDK virtual-thread builder without creating a thread or requiring a reflective call. */
    private static boolean virtualThreadApiAvailable() {
        try {
            Thread.ofVirtual();
            return true;
        } catch (RuntimeException | LinkageError error) {
            return false;
        }
    }

    /** Searches the small built-in Ja architecture and operations knowledge base. */
    @JaTool(
            name = "knowledge_search",
            description = "Search built-in Ja DDD, OkHttp/Jackson, Pi loops, Tree Session, Spring Starter, Java 21, and operations knowledge.",
            readOnly = true,
            concurrencySafe = true)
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

    /**
     * Runs a cancellable five-step batch job and publishes progress every 500 milliseconds.
     *
     * <p>The default duration is approximately 2.5 seconds. The wait uses a cancellation latch so an
     * abort does not leave a sleeping worker behind or delay the run's terminal event.
     */
    @JaTool(
            name = "batch_diagnostic_job",
            description = "Run an observable five-step diagnostic job with progressive updates and cooperative cancellation.",
            readOnly = false,
            concurrencySafe = false)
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

    /** Preserves the direct Java calling convention for isolated non-runtime tool tests. */
    public Map<String, Object> refundOrder(String orderId, BigDecimal amount, String reason) {
        return refundOrder(orderId, amount, reason, null);
    }

    /**
     * Records one approved customer refund in the real ledger after human approval.
     *
     * <p>The tool is declared non-read-only and non-concurrency-safe with {@code requiresApproval},
     * so the framework's preflight suspends the batch before this method can run. Only an approved
     * resume invokes the method; denied or expired approvals leave the ledger untouched.
     *
     * <p>Amounts are validated by the single authoritative {@link
     * DemoRefundLedger#validateAndNormalizeAmount(BigDecimal)} both by the pre-approval guardrail
     * and again here at the execution boundary. The persisted {@code refundId} is always returned
     * so idempotent replays and concurrent calls observe the same stable identifier.
     */
    @JaTool(
            name = "refund_order",
            description = "Issue a customer refund for a verified order; requires explicit human approval.",
            readOnly = false,
            concurrencySafe = false,
            requiresApproval = true)
    public Map<String, Object> refundOrder(
            @JaParam(description = "Order identifier such as ORD-20261221-1024") String orderId,
            @JaParam(description = "Refund amount in CNY, at most 2 decimal places") BigDecimal amount,
            @JaParam(description = "Refund reason") String reason,
            ToolCallContext context) {
        if (orderId == null || orderId.isBlank()) {
            throw JaException.invalidArgument("orderId must not be blank");
        }
        BigDecimal normalizedAmount = DemoRefundLedger.validateAndNormalizeAmount(amount);
        if (reason == null || reason.isBlank()) {
            throw JaException.invalidArgument("reason must not be blank");
        }
        DemoRefundLedger.RefundRecord record = context == null
                ? refundLedger.record(orderId, normalizedAmount, reason)
                : refundLedger.record(
                        context.sessionId(), context.toolCallId(), orderId, normalizedAmount, reason);
        int orderCount = refundLedger.countForOrder(record.orderId());
        int totalCount = refundLedger.totalCount();
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("status", "REFUNDED");
        result.put("orderId", record.orderId());
        result.put("amount", record.amount());
        result.put("reason", record.reason());
        result.put("refundId", record.refundId());
        result.put("timestamp", record.timestamp().toString());
        result.put("ledgerCountForOrder", orderCount);
        result.put("totalLedgerCount", totalCount);
        result.put("message", "Refund recorded for order " + record.orderId()
                + " (CNY " + record.amount().toPlainString() + ")");
        return result;
    }

    /**
     * Parses an exact CNY refund amount from a raw tool-argument JSON value.
     *
     * <p>The raw text is preserved so {@code 12.340} keeps {@code scale == 3} and is rejected by
     * {@link DemoRefundLedger#validateAndNormalizeAmount(BigDecimal)} before any approval batch is
     * created. Both JSON numbers and JSON strings are accepted; parsing never goes through {@code
     * double}.
     *
     * @param value raw JSON value from the tool arguments
     * @return the exact BigDecimal, or null when the value is absent or not numeric
     * @throws JaException when the text is present but not parseable as a decimal
     */
    public static BigDecimal parseExactAmount(io.github.kongweiguang.ja.ai.domain.json.JsonValue value) {
        if (value == null) {
            return null;
        }
        if (value instanceof io.github.kongweiguang.ja.ai.domain.json.JsonNumber number) {
            return number.value();
        }
        if (value instanceof io.github.kongweiguang.ja.ai.domain.json.JsonString string) {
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

    /**
     * Returns deterministic warehouse inventory and fulfillment status for one order.
     *
     * <p>The result depends only on the order identifier so repeated checks, retries, and live
     * verifications observe the same JSON without random or clock-driven drift.
     */
    @JaTool(
            name = "check_inventory",
            description = "Check warehouse inventory and fulfillment status for an order.",
            readOnly = true,
            concurrencySafe = true)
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

    /** Builds one immutable progressive result with machine-readable and human-readable progress. */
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
            // The cancellation scope is already ending; there is no useful recovery action.
        }
    }

    /** Immutable knowledge-base record used only by the local search tool. */
    private record KnowledgeEntry(String id, String title, String body, String keywords) {
    }

    /** Search score and its associated immutable entry. */
    private record ScoredKnowledge(KnowledgeEntry entry, int score) {
    }

}
