/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.infrastructure;

import io.github.kongweiguang.ja.ai.error.JaException;
import io.github.kongweiguang.ja.ai.json.JacksonJsonCodec;
import io.github.kongweiguang.ja.ai.json.JsonArray;
import io.github.kongweiguang.ja.ai.json.JsonBoolean;
import io.github.kongweiguang.ja.ai.json.JsonCodec;
import io.github.kongweiguang.ja.ai.json.JsonNumber;
import io.github.kongweiguang.ja.ai.json.JsonObject;
import io.github.kongweiguang.ja.ai.json.JsonString;
import io.github.kongweiguang.ja.ai.json.JsonValue;
import io.github.kongweiguang.ja.ai.model.AssistantMessage;
import io.github.kongweiguang.ja.ai.model.AttachmentLimits;
import io.github.kongweiguang.ja.ai.model.CompletionRequest;
import io.github.kongweiguang.ja.ai.model.ContentBlock;
import io.github.kongweiguang.ja.ai.model.MediaModality;
import io.github.kongweiguang.ja.ai.model.Message;
import io.github.kongweiguang.ja.ai.model.ModelCapabilities;
import io.github.kongweiguang.ja.ai.model.ModelRef;
import io.github.kongweiguang.ja.ai.model.StopReason;
import io.github.kongweiguang.ja.ai.model.TextContent;
import io.github.kongweiguang.ja.ai.model.ToolCall;
import io.github.kongweiguang.ja.ai.model.ToolDefinition;
import io.github.kongweiguang.ja.ai.model.ToolResultMessage;
import io.github.kongweiguang.ja.ai.model.Usage;
import io.github.kongweiguang.ja.ai.model.UserMessage;
import io.github.kongweiguang.ja.ai.spi.ModelProvider;
import io.github.kongweiguang.ja.ai.stream.AssistantMessageEvent;
import io.github.kongweiguang.ja.ai.stream.CancellationToken;
import io.github.kongweiguang.ja.ai.stream.CancellationTokenSource;
import io.github.kongweiguang.ja.ai.stream.DefaultEventStream;
import io.github.kongweiguang.ja.ai.stream.EventStream;
import io.github.kongweiguang.ja.ai.stream.ModelEventSink;
import io.github.kongweiguang.ja.ai.provider.AssistantMessageAccumulator;
import java.math.BigDecimal;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * High-fidelity, credential-free {@link ModelProvider} for the executable demo.
 *
 * <p>Each request gets an isolated accumulator and cancellation scope. Scenario state is keyed by
 * the runtime's run id only to remember the original scenario across tool, approval, correction,
 * and steering turns; all emitted content and tool arguments remain request-local. Real tool
 * results, attachments, approval decisions, and correction diagnostics are read from the next
 * completion request, so later turns are genuine Agent loop iterations rather than canned responses.
 *
 * @author kongweiguang
 */
public final class DemoSimulatedProvider implements ModelProvider {
    public static final String API = "demo-sim";
    private static final Logger LOGGER = LoggerFactory.getLogger(DemoSimulatedProvider.class);
    private static final int MAX_REMEMBERED_RUNS = 256;
    private static final int TEXT_CHUNK_CODE_POINTS = 32;
    private static final String RISK_REVIEWER_PROFILE_ID = "risk-reviewer";
    private static final Pattern ORDER_ID_PATTERN = Pattern.compile("ORD-[A-Za-z0-9-]+");
    private static final Pattern INVOICE_ID_PATTERN =
            Pattern.compile("INV-[A-Za-z0-9-]+", Pattern.CASE_INSENSITIVE);
    private static final Pattern TICKET_ID_PATTERN =
            Pattern.compile("TKT-[A-Za-z0-9-]+", Pattern.CASE_INSENSITIVE);
    private static final Pattern SLA_TIER_PATTERN =
            Pattern.compile("\\b(ENTERPRISE|GOLD|STANDARD)\\b", Pattern.CASE_INSENSITIVE);
    private static final Pattern VERDICT_DIRECTIVE =
            Pattern.compile("(?im)^\\s*VERDICT\\s*:\\s*(PASS|REVIEW_REQUIRED|REJECT)\\b");
    private static final ModelCapabilities FULL_CAPABILITIES = new ModelCapabilities(
            true,
            true,
            true,
            true,
            Set.of(
                    MediaModality.TEXT,
                    MediaModality.IMAGE,
                    MediaModality.PDF,
                    MediaModality.TEXT_DOCUMENT),
            fullMimeTypes(),
            AttachmentLimits.defaults());

    private final JsonCodec codec = new JacksonJsonCodec();
    private final ConcurrentHashMap<String, DemoScriptState> scripts = new ConcurrentHashMap<>();
    private final ConcurrentLinkedQueue<String> scriptOrder = new ConcurrentLinkedQueue<>();
    private final AtomicLong localIds = new AtomicLong();
    private final AtomicLong callIds = new AtomicLong();

    /** Returns the open protocol route handled by this provider. */
    @Override
    public String api() {
        return API;
    }

    /**
     * Declares the full demo protocol ceiling intersected with the model route's own capabilities.
     *
     * <p>Intersection only narrows capabilities, so a restricted model route can never gain schema
     * or media support merely because the simulated provider is selected.
     */
    @Override
    public ModelCapabilities capabilities(ModelRef model) {
        Objects.requireNonNull(model, "model");
        return FULL_CAPABILITIES.intersect(model.capabilities());
    }

    /** Builds the complete image and document MIME allow-list declared by the simulated route. */
    private static Set<String> fullMimeTypes() {
        LinkedHashSet<String> types = new LinkedHashSet<>(AttachmentLimits.DEFAULT_IMAGE_MIME_TYPES);
        types.addAll(AttachmentLimits.DEFAULT_DOCUMENT_MIME_TYPES);
        return Set.copyOf(types);
    }

    /**
     * Starts a scenario on a virtual thread, delivering every emitted event (including terminal
     * {@code Done}/{@code Error}) synchronously to {@code sink} in exact order before completing or
     * failing the returned replayable stream.
     *
     * <p>No global script queue is used: concurrent sessions cannot consume one another's steps.
     */
    @Override
    public EventStream<AssistantMessageEvent, AssistantMessage> stream(
            CompletionRequest request, CancellationToken cancellation, ModelEventSink sink) {
        Objects.requireNonNull(request, "request");
        Objects.requireNonNull(cancellation, "cancellation");
        Objects.requireNonNull(sink, "sink");
        if (!supports(request.model())) {
            throw JaException.invalidArgument("Demo provider requires api " + API);
        }
        CancellationTokenSource requestCancellation = new CancellationTokenSource();
        AutoCloseable parentRegistration = cancellation.onCancel(
                () -> requestCancellation.cancel(cancellation.reason()));
        DefaultEventStream<AssistantMessageEvent, AssistantMessage> stream = new DefaultEventStream<>(
                DefaultEventStream.DEFAULT_SUBSCRIBER_CAPACITY,
                DefaultEventStream.DEFAULT_HISTORY_CAPACITY,
                () -> requestCancellation.cancel("Stream cancelled"));
        String scriptKey = scriptKey(request);
        Thread.startVirtualThread(
                () -> execute(request, scriptKey, requestCancellation, parentRegistration, stream, sink));
        return stream;
    }

    /** Executes one isolated scenario and always publishes exactly one terminal stream outcome. */
    private void execute(
            CompletionRequest request,
            String scriptKey,
            CancellationTokenSource cancellation,
            AutoCloseable parentRegistration,
            DefaultEventStream<AssistantMessageEvent, AssistantMessage> stream,
            ModelEventSink sink) {
        AssistantMessageAccumulator accumulator = new AssistantMessageAccumulator(request, stream, sink);
        try {
            cancellation.throwIfCancelled();
            accumulator.start();
            RequestScript script = script(request, scriptKey);
            if (isRiskReviewer(request)) {
                emitRiskReview(accumulator, stream, request, script, cancellation);
                return;
            }
            DemoScenario scenario = effectiveScenario(request, script.scenario());
            emitScenario(accumulator, stream, request, script, scenario, cancellation);
        } catch (Throwable error) {
            JaException failure = normalize(error, cancellation);
            AssistantMessage message = accumulator.error(failure);
            accumulator.failStream(
                    new AssistantMessageEvent.Error(message.stopReason(), message, failure), failure);
        } finally {
            closeRegistration(parentRegistration);
            cancellation.close();
        }
    }

    /** Selects the response plan from request shape and the stored prompt scenario. */
    private void emitScenario(
            AssistantMessageAccumulator accumulator,
            DefaultEventStream<AssistantMessageEvent, AssistantMessage> stream,
            CompletionRequest request,
            RequestScript script,
            DemoScenario scenario,
            CancellationToken cancellation) {
        switch (scenario) {
            case ORDER_REFUND_FLAGSHIP -> emitOrderRefundFlagship(
                    accumulator, stream, request, script, cancellation);
            case INCIDENT, CALC, LONG -> {
                if (!script.toolBatchEmitted()
                        && DemoStructuredPayloads.currentToolResults(request).isEmpty()) {
                    emitFirstTurn(accumulator, script, scenario, cancellation);
                    script.state().markToolBatchEmitted();
                    complete(accumulator, stream, request, script, StopReason.TOOL_USE, "");
                } else {
                    emitFinalReport(accumulator, stream, request, script, scenario, cancellation);
                }
            }
            case GENERAL -> emitFinalReport(accumulator, stream, request, script, scenario, cancellation);
            case APPROVAL_SINGLE, APPROVAL_EXPIRY -> emitApprovalSingle(
                    accumulator, stream, request, script, scenario, cancellation);
            case APPROVAL_BATCH -> emitApprovalBatch(
                    accumulator, stream, request, script, cancellation);
            case STRUCTURED_RETRY -> emitStructuredRetry(
                    accumulator, stream, request, script, cancellation);
            case MULTIMODAL -> emitFinalReport(accumulator, stream, request, script, scenario, cancellation);
            case SUBRUN -> emitSubrun(accumulator, stream, request, script, cancellation);
            case COMBINED -> emitCombined(accumulator, stream, request, script, cancellation);
            case EXTERNAL_TOOL -> emitExternalTool(accumulator, stream, request, script, cancellation);
            case LARGE_OUTPUT -> emitLargeOutput(accumulator, stream, request, script, cancellation);
            case PAUSE_DEMO -> emitPauseDemo(accumulator, stream, request, script, cancellation);
            case GUARDRAIL_DEMO -> emitGuardrailDemo(accumulator, stream, request, script, cancellation);
            case TOOL_SEARCH_DEMO -> emitToolSearchDemo(accumulator, stream, request, script, cancellation);
        }
    }

    /**
     * Exercises deferred tool discovery in demo mode: first calls {@code tool_search} to unlock one
     * or more matching deferred tools ({@code lookup_invoice}, {@code inspect_service_health},
     * {@code query_support_ticket}, or {@code get_sla_policy}) using user-supplied invoice/ticket/
     * tier tokens when present, then invokes the newly unlocked tools on the next turn and
     * summarizes only the executed tool outputs.
     */
    private void emitToolSearchDemo(
            AssistantMessageAccumulator accumulator,
            DefaultEventStream<AssistantMessageEvent, AssistantMessage> stream,
            CompletionRequest request,
            RequestScript script,
            CancellationToken cancellation) {
        String rawPrompt = script.latestUserText() == null ? "" : script.latestUserText();
        String prompt = rawPrompt.toLowerCase(Locale.ROOT);
        String invoiceId = extractPatternToken(INVOICE_ID_PATTERN, rawPrompt, "INV-2026-8801");
        String ticketId = extractPatternToken(TICKET_ID_PATTERN, rawPrompt, "TKT-2026-4092");
        String slaTier = extractPatternToken(SLA_TIER_PATTERN, rawPrompt, "ENTERPRISE");

        List<DeferredToolTarget> targets = new ArrayList<>();
        List<String> queryTerms = new ArrayList<>();
        if (prompt.contains("lookup_invoice")
                || prompt.contains("发票")
                || prompt.contains("invoice")
                || INVOICE_ID_PATTERN.matcher(rawPrompt).find()) {
            targets.add(new DeferredToolTarget(
                    "lookup_invoice",
                    JsonObject.builder().put("invoiceId", invoiceId).build()));
            queryTerms.add("invoice billing finance");
        }
        if (prompt.contains("inspect_service_health") || prompt.contains("服务健康")) {
            String serviceName = prompt.contains("order-api")
                    ? "order-api"
                    : prompt.contains("inventory-sync")
                            ? "inventory-sync"
                            : "payment-gateway";
            targets.add(new DeferredToolTarget(
                    "inspect_service_health",
                    JsonObject.builder().put("serviceName", serviceName).build()));
            queryTerms.add("service health monitoring");
        }
        if (prompt.contains("query_support_ticket")
                || prompt.contains("工单")
                || TICKET_ID_PATTERN.matcher(rawPrompt).find()) {
            targets.add(new DeferredToolTarget(
                    "query_support_ticket",
                    JsonObject.builder().put("ticketId", ticketId).build()));
            queryTerms.add("support ticket crm");
        }
        if (prompt.contains("get_sla_policy") || prompt.contains("sla")) {
            targets.add(new DeferredToolTarget(
                    "get_sla_policy",
                    JsonObject.builder().put("tier", slaTier).build()));
            queryTerms.add("sla policy compliance");
        }
        if (targets.isEmpty()) {
            targets.add(new DeferredToolTarget(
                    "lookup_invoice",
                    JsonObject.builder().put("invoiceId", invoiceId).build()));
            queryTerms.add("invoice billing finance");
        }

        boolean needsUnlock = targets.stream().anyMatch(target -> !hasTool(request, target.toolName()));
        if (hasTool(request, "tool_search")
                && DemoStructuredPayloads.lastCurrentToolResult(request, "tool_search") == null
                && needsUnlock) {
            emitThinking(accumulator,
                    "目标能力属于延迟工具，首轮未注入上下文。先调用 tool_search 按需检索并动态解锁对应工具。",
                    cancellation);
            emitToolCall(accumulator, script, "tool_search",
                    JsonObject.builder()
                            .put("query", String.join(" ", queryTerms))
                            .put("limit", 4)
                            .build(),
                    cancellation);
            complete(accumulator, stream, request, script, StopReason.TOOL_USE, "");
            return;
        }

        List<DeferredToolTarget> pendingCalls = targets.stream()
                .filter(target -> hasTool(request, target.toolName())
                        && DemoStructuredPayloads.lastCurrentToolResult(request, target.toolName()) == null)
                .toList();
        if (!pendingCalls.isEmpty()) {
            String names = pendingCalls.stream()
                    .map(DeferredToolTarget::toolName)
                    .reduce((left, right) -> left + ", " + right)
                    .orElse("");
            emitThinking(accumulator,
                    "已通过 tool_search 动态解锁延迟工具 " + names + "，现在执行真实只读查询。",
                    cancellation);
            for (DeferredToolTarget target : pendingCalls) {
                emitToolCall(accumulator, script, target.toolName(), target.arguments(), cancellation);
            }
            complete(accumulator, stream, request, script, StopReason.TOOL_USE, "");
            return;
        }
        emitFinalReport(accumulator, stream, request, script, DemoScenario.TOOL_SEARCH_DEMO, cancellation);
    }

    /** Extracts a normalized uppercase token matching {@code pattern} from prompt text, or falls back. */
    private static String extractPatternToken(Pattern pattern, String prompt, String fallback) {
        if (prompt == null || prompt.isBlank()) {
            return fallback;
        }
        Matcher matcher = pattern.matcher(prompt);
        if (matcher.find()) {
            return matcher.group().toUpperCase(Locale.ROOT);
        }
        return fallback;
    }

    /** Target deferred tool name and request-derived arguments for {@link #emitToolSearchDemo}. */
    private record DeferredToolTarget(String toolName, JsonObject arguments) {
    }

    /** Calls the client-executed {@code browser_capture_context} tool, then summarizes its result. */
    private void emitExternalTool(
            AssistantMessageAccumulator accumulator,
            DefaultEventStream<AssistantMessageEvent, AssistantMessage> stream,
            CompletionRequest request,
            RequestScript script,
            CancellationToken cancellation) {
        if (hasTool(request, "browser_capture_context")
                && DemoStructuredPayloads.lastCurrentToolResult(request, "browser_capture_context") == null) {
            emitThinking(accumulator,
                    "用户请求读取浏览器客户端上下文。我会调用外部工具 browser_capture_context；"
                            + "框架将通过 EXTERNAL_CALL 挂起等待前端回传真实上下文。",
                    cancellation);
            JsonObject args = JsonObject.builder()
                    .put("includeSelection", true)
                    .put("includeViewport", true)
                    .build();
            emitToolCall(accumulator, script, "browser_capture_context", args, cancellation);
            complete(accumulator, stream, request, script, StopReason.TOOL_USE, "");
            return;
        }
        emitFinalReport(accumulator, stream, request, script, DemoScenario.EXTERNAL_TOOL, cancellation);
    }

    /** Calls {@code generate_large_report}, receives the offloaded preview reference, and summarizes it. */
    private void emitLargeOutput(
            AssistantMessageAccumulator accumulator,
            DefaultEventStream<AssistantMessageEvent, AssistantMessage> stream,
            CompletionRequest request,
            RequestScript script,
            CancellationToken cancellation) {
        if (hasTool(request, "generate_large_report")
                && DemoStructuredPayloads.lastCurrentToolResult(request, "generate_large_report") == null) {
            emitThinking(accumulator,
                    "用户请求大日志分析。我会调用 generate_large_report 生成约 120 行诊断日志，"
                            + "触发 OffloadingToolOutputProjector 自动卸载并生成可分页检索的 outputId。",
                    cancellation);
            JsonObject args = JsonObject.builder().put("lines", 120).build();
            emitToolCall(accumulator, script, "generate_large_report", args, cancellation);
            complete(accumulator, stream, request, script, StopReason.TOOL_USE, "");
            return;
        }
        emitFinalReport(accumulator, stream, request, script, DemoScenario.LARGE_OUTPUT, cancellation);
    }

    /**
     * Runs a multi-turn diagnostic taking roughly 6-8 seconds across safe-boundary checkpoints so
     * operators or E2E tests can reliably observe {@code PAUSE} and {@code RESUME}.
     */
    private void emitPauseDemo(
            AssistantMessageAccumulator accumulator,
            DefaultEventStream<AssistantMessageEvent, AssistantMessage> stream,
            CompletionRequest request,
            RequestScript script,
            CancellationToken cancellation) {
        String step1Tool = hasTool(request, "system_time") ? "system_time" : "query_order";
        if (hasTool(request, step1Tool)
                && DemoStructuredPayloads.lastCurrentToolResult(request, step1Tool) == null) {
            emitThinking(accumulator, "暂停演示阶段 1/3：执行基线核对（" + step1Tool + "）。", cancellation);
            emitText(accumulator, "阶段 1/3：正在采集基线信息，此时可点击右上角暂停按钮。", cancellation);
            awaitPauseDemoDelay(cancellation, 2_200L);
            JsonObject args = "query_order".equals(step1Tool)
                    ? JsonObject.builder().put("orderId", "ORD-20261221-1024").build()
                    : JsonObject.empty();
            emitToolCall(accumulator, script, step1Tool, args, cancellation);
            complete(accumulator, stream, request, script, StopReason.TOOL_USE, "");
            return;
        }
        String step2Tool = hasTool(request, "server_metrics") ? "server_metrics" : "check_inventory";
        if (hasTool(request, step2Tool)
                && DemoStructuredPayloads.lastCurrentToolResult(request, step2Tool) == null) {
            emitThinking(accumulator, "暂停演示阶段 2/3：执行状态核验（" + step2Tool + "）。", cancellation);
            emitText(accumulator, "阶段 2/3：正在核验状态指标，安全边界支持暂停与恢复。", cancellation);
            awaitPauseDemoDelay(cancellation, 2_200L);
            JsonObject args = "check_inventory".equals(step2Tool)
                    ? JsonObject.builder().put("orderId", "ORD-20261221-1024").build()
                    : JsonObject.empty();
            emitToolCall(accumulator, script, step2Tool, args, cancellation);
            complete(accumulator, stream, request, script, StopReason.TOOL_USE, "");
            return;
        }
        if (hasTool(request, "calculate")
                && DemoStructuredPayloads.lastCurrentToolResult(request, "calculate") == null) {
            emitThinking(accumulator, "暂停演示阶段 3/3：计算诊断评分表达式。", cancellation);
            emitText(accumulator, "阶段 3/3：正在计算综合诊断评分。", cancellation);
            awaitPauseDemoDelay(cancellation, 2_000L);
            emitToolCall(accumulator, script, "calculate",
                    JsonObject.builder().put("expression", "(42 + 58) / 2").build(), cancellation);
            complete(accumulator, stream, request, script, StopReason.TOOL_USE, "");
            return;
        }
        emitFinalReport(accumulator, stream, request, script, DemoScenario.PAUSE_DEMO, cancellation);
    }

    /**
     * Emits mock PII (email and China mobile phone) so {@code PiiRedactionGuardrail} genuinely
     * redacts the assistant output and emits {@code GuardrailTriggered}.
     */
    private void emitGuardrailDemo(
            AssistantMessageAccumulator accumulator,
            DefaultEventStream<AssistantMessageEvent, AssistantMessage> stream,
            CompletionRequest request,
            RequestScript script,
            CancellationToken cancellation) {
        String thinking = "用户请求安全护栏脱敏演示。我会输出包含示例邮箱与手机号的诊断文本，"
                + "由框架的 PiiRedactionGuardrail 在输出提交前真实执行脱敏。";
        if (DemoStructuredPayloads.isStructured(request)) {
            JsonObject payload = DemoStructuredPayloads.validPayload(request);
            emitStructuredPayload(accumulator, stream, request, script, payload, thinking, cancellation);
            return;
        }
        String sample = "## PII 脱敏演示报告\n\n"
                + "以下字段由模拟模型生成，应被框架 `PiiRedactionGuardrail` 自动脱敏：\n\n"
                + "- 联系邮箱：alice.demo@example.com\n"
                + "- 联系电话：13812345678\n"
                + "- 说明：若你在消息中看到 `[redacted-email]` 或 `[redacted-phone]`，说明输出护栏已生效。\n";
        emitThinking(accumulator, thinking, cancellation);
        emitText(accumulator, sample, cancellation);
        complete(accumulator, stream, request, script, StopReason.STOP, sample);
    }

    /**
     * Executes the flagship multi-step order refund analysis loop using real Ja 1.0 tools:
     * {@code query_order}/{@code check_inventory} -> {@code ask_user} -> {@code delegate_subtask}
     * ({@code risk-reviewer}) -> {@code wait_subtasks} -> {@code refund_order} -> {@code OrderAnalysis}.
     */
    private void emitOrderRefundFlagship(
            AssistantMessageAccumulator accumulator,
            DefaultEventStream<AssistantMessageEvent, AssistantMessage> stream,
            CompletionRequest request,
            RequestScript script,
            CancellationToken cancellation) {
        String orderId = "ORD-20261221-1024";
        if (hasTool(request, "query_order")
                && DemoStructuredPayloads.lastCurrentToolResult(request, "query_order") == null) {
            emitThinking(accumulator,
                    "开始执行旗舰订单退款分析：先并行查询订单详情与仓库库存。",
                    cancellation);
            emitToolCall(accumulator, script, "query_order",
                    JsonObject.builder().put("orderId", orderId).build(), cancellation);
            if (hasTool(request, "check_inventory")) {
                emitToolCall(accumulator, script, "check_inventory",
                        JsonObject.builder().put("orderId", orderId).build(), cancellation);
            }
            complete(accumulator, stream, request, script, StopReason.TOOL_USE, "");
            return;
        }
        ToolResultMessage askResult = DemoStructuredPayloads.lastCurrentToolResult(request, "ask_user");
        if (hasTool(request, "ask_user") && askResult == null) {
            emitThinking(accumulator,
                    "订单与库存已核对。现在通过 ask_user 挂起并请操作员补充退款原因与退款方式。",
                    cancellation);
            JsonObject schema = JsonObject.builder()
                    .put("type", "object")
                    .put("properties", JsonObject.builder()
                            .put("refundReason", JsonObject.builder()
                                    .put("type", "string")
                                    .put("title", "退款原因")
                                    .put("minLength", 1)
                                    .put("maxLength", 200)
                                    .build())
                            .put("refundMethod", JsonObject.builder()
                                    .put("type", "string")
                                    .put("title", "退款方式")
                                    .put("enum", JsonArray.of(
                                            new JsonString("ORIGINAL_PAYMENT"),
                                            new JsonString("STORE_CREDIT")))
                                    .build())
                            .build())
                    .put("required", JsonArray.of(
                            new JsonString("refundReason")))
                    .build();
            JsonObject askArgs = JsonObject.builder()
                    .put("title", "待补充退款信息")
                    .put("description", "请填写退款原因并选择退款方式，提交后将继续执行风险审核与退款审批。")
                    .put("schema", schema)
                    .build();
            emitToolCall(accumulator, script, "ask_user", askArgs, cancellation);
            complete(accumulator, stream, request, script, StopReason.TOOL_USE, "");
            return;
        }
        ToolResultMessage delegate = DemoStructuredPayloads.lastCurrentToolResult(request, "delegate_subtask");
        if (hasTool(request, "delegate_subtask") && delegate == null) {
            emitThinking(accumulator,
                    "已收集操作员补充信息，现在派生只读风险审核子任务 risk-reviewer。",
                    cancellation);
            JsonObject args = JsonObject.builder()
                    .put("profileId", "risk-reviewer")
                    .put("task", "核验订单 " + orderId + " 的退款风险与库存状态，给出简短审核意见")
                    .put("backgroundSummary", "主流程订单退款分析派生只读审核")
                    .put("inheritContext", false)
                    .build();
            emitToolCall(accumulator, script, "delegate_subtask", args, cancellation);
            complete(accumulator, stream, request, script, StopReason.TOOL_USE, "");
            return;
        }
        ToolResultMessage waitResult = DemoStructuredPayloads.lastCurrentToolResult(request, "wait_subtasks");
        if (hasTool(request, "wait_subtasks")
                && delegate != null
                && !delegate.isError()
                && waitResult == null) {
            String childRunId = extractChildRunId(delegate);
            if (childRunId != null) {
                emitThinking(accumulator,
                        "等待只读风险审核子任务完成并汇总结果。",
                        cancellation);
                JsonObject waitArgs = JsonObject.builder()
                        .put("childRunIds", JsonArray.of(new JsonString(childRunId)))
                        .put("requireAll", true)
                        .put("timeoutSeconds", 15)
                        .build();
                emitToolCall(accumulator, script, "wait_subtasks", waitArgs, cancellation);
                complete(accumulator, stream, request, script, StopReason.TOOL_USE, "");
                return;
            }
        }
        if (hasTool(request, "refund_order")
                && DemoStructuredPayloads.lastCurrentToolResult(request, "refund_order") == null) {
            String refundMethod = null;
            if (hasTool(request, "ask_user")) {
                RefundInput input = extractRefundInput(askResult);
                if (input.error() != null) {
                    emitBlockedFlagship(
                            accumulator,
                            stream,
                            request,
                            script,
                            "PENDING_USER_INPUT",
                            input.error(),
                            null,
                            cancellation);
                    return;
                }
                refundMethod = input.method();
                if (hasTool(request, "delegate_subtask") || hasTool(request, "wait_subtasks")) {
                    RiskReviewResult review = validateRiskReview(delegate, waitResult);
                    if (!review.passed()) {
                        emitBlockedFlagship(
                                accumulator,
                                stream,
                                request,
                                script,
                                "RISK_REVIEW_BLOCKED",
                                review.blockReason(),
                                refundMethod,
                                cancellation);
                        return;
                    }
                }
                emitThinking(accumulator,
                        "风险审核已通过且操作员信息完整，现在发起需人工批准的 refund_order；审批通过后写入 DemoRefundLedger。",
                        cancellation);
                emitToolCall(accumulator, script, "refund_order",
                        refundArgs(orderId, "128.00", input.reason(), refundMethod), cancellation);
                complete(accumulator, stream, request, script, StopReason.TOOL_USE, "");
                return;
            }
            if (hasTool(request, "delegate_subtask") || hasTool(request, "wait_subtasks")) {
                RiskReviewResult review = validateRiskReview(delegate, waitResult);
                if (!review.passed()) {
                    emitBlockedFlagship(
                            accumulator,
                            stream,
                            request,
                            script,
                            "RISK_REVIEW_BLOCKED",
                            review.blockReason(),
                            null,
                            cancellation);
                    return;
                }
            }
            emitBlockedFlagship(
                    accumulator,
                    stream,
                    request,
                    script,
                    "PENDING_USER_INPUT",
                    "缺少操作员补充的退款原因（refundReason），已暂停发起退款。",
                    null,
                    cancellation);
            return;
        }
        if (DemoStructuredPayloads.isStructured(request)) {
            JsonObject payload = DemoStructuredPayloads.validPayload(request);
            emitStructuredPayload(accumulator, stream, request, script, payload,
                    "全部工具、审核与退款步骤已完成，按 OrderAnalysis 合同输出结构化结论。",
                    cancellation);
            return;
        }
        emitFinalReport(accumulator, stream, request, script, DemoScenario.ORDER_REFUND_FLAGSHIP, cancellation);
    }

    /** Emits one approval-gated refund request when authorized, then summarizes the real approval result. */
    private void emitApprovalSingle(
            AssistantMessageAccumulator accumulator,
            DefaultEventStream<AssistantMessageEvent, AssistantMessage> stream,
            CompletionRequest request,
            RequestScript script,
            DemoScenario scenario,
            CancellationToken cancellation) {
        if (hasTool(request, "refund_order")
                && DemoStructuredPayloads.lastCurrentToolResult(request, "refund_order") == null) {
            emitThinking(accumulator,
                    "用户请求一笔退款审批。我会调用需要人工批准的 refund_order；在真实审批通过前工具不会执行，"
                            + "账本也不会产生记录。",
                    cancellation);
            emitToolCall(accumulator, script, "refund_order",
                    refundArgs("ORD-20261221-1024", "128.00", "商品运输破损"), cancellation);
            complete(accumulator, stream, request, script, StopReason.TOOL_USE, "");
            return;
        }
        emitFinalReport(accumulator, stream, request, script, scenario, cancellation);
    }

    /** Emits three parallel calls in one batch when authorized, then summarizes every real result in order. */
    private void emitApprovalBatch(
            AssistantMessageAccumulator accumulator,
            DefaultEventStream<AssistantMessageEvent, AssistantMessage> stream,
            CompletionRequest request,
            RequestScript script,
            CancellationToken cancellation) {
        boolean canCheckInventory = hasTool(request, "check_inventory");
        boolean canRefund = hasTool(request, "refund_order");
        if (DemoStructuredPayloads.currentToolResults(request).isEmpty()
                && (canCheckInventory || canRefund)) {
            emitThinking(accumulator,
                    "用户要求批量处理两笔退款。我会在同一批并行发起当前角色授权的库存查询与退款审批；"
                            + "框架会冻结完整调用批次，并在真实审批决定后按原始顺序返回结果。",
                    cancellation);
            if (canCheckInventory) {
                emitToolCall(accumulator, script, "check_inventory",
                        JsonObject.builder().put("orderId", "ORD-1024").build(), cancellation);
            }
            if (canRefund) {
                emitToolCall(accumulator, script, "refund_order",
                        refundArgs("ORD-1024", "128.00", "商品运输破损"), cancellation);
                emitToolCall(accumulator, script, "refund_order",
                        refundArgs("ORD-1025", "68.00", "重复下单"), cancellation);
            }
            complete(accumulator, stream, request, script, StopReason.TOOL_USE, "");
            return;
        }
        emitFinalReport(accumulator, stream, request, script, DemoScenario.APPROVAL_BATCH, cancellation);
    }

    /** Emits an intentionally invalid candidate first, then a schema-valid answer after correction. */
    private void emitStructuredRetry(
            AssistantMessageAccumulator accumulator,
            DefaultEventStream<AssistantMessageEvent, AssistantMessage> stream,
            CompletionRequest request,
            RequestScript script,
            CancellationToken cancellation) {
        boolean correction = DemoStructuredPayloads.hasCorrectionDiagnostic(request.messages());
        JsonObject payload = correction
                ? DemoStructuredPayloads.validPayload(request)
                : DemoStructuredPayloads.invalidPayload(request);
        String thinking = correction
                ? "已收到框架的纠正诊断，本轮返回符合合同的完整结构化终答，交由真实校验器复核。"
                : "结构化输出已启用；本轮先返回缺少必需字段的候选，由框架真实校验并触发有限纠正。";
        emitStructuredPayload(accumulator, stream, request, script, payload, thinking, cancellation);
    }

    /** Emits a structured payload over the active native or synthetic-tool channel. */
    private void emitStructuredPayload(
            AssistantMessageAccumulator accumulator,
            DefaultEventStream<AssistantMessageEvent, AssistantMessage> stream,
            CompletionRequest request,
            RequestScript script,
            JsonObject payload,
            String thinking,
            CancellationToken cancellation) {
        if (request.responseFormat() != null) {
            String json = codec.toJson(payload);
            emitThinking(accumulator, thinking, cancellation);
            emitText(accumulator, json, cancellation);
            complete(accumulator, stream, request, script, StopReason.STOP, json);
            return;
        }
        if (DemoStructuredPayloads.hasSyntheticTool(request)) {
            emitThinking(accumulator, thinking, cancellation);
            emitToolCall(accumulator, script, DemoStructuredPayloads.SYNTHETIC_TOOL, payload, cancellation);
            complete(accumulator, stream, request, script, StopReason.TOOL_USE, "");
            return;
        }
        String json = codec.toJson(payload);
        emitThinking(accumulator, thinking, cancellation);
        emitText(accumulator, json, cancellation);
        complete(accumulator, stream, request, script, StopReason.STOP, json);
    }

    /** Delegates a database-analysis subtask, reads its real handle, then summarizes the result. */
    private void emitSubrun(
            AssistantMessageAccumulator accumulator,
            DefaultEventStream<AssistantMessageEvent, AssistantMessage> stream,
            CompletionRequest request,
            RequestScript script,
            CancellationToken cancellation) {
        ToolResultMessage delegate = DemoStructuredPayloads.lastCurrentToolResult(
                request, "delegate_subtask");
        if (delegate == null) {
            if (hasTool(request, "delegate_subtask")) {
                emitThinking(accumulator,
                        "用户要求委派数据库分析子任务。我会调用 delegate_subtask 创建独立子 Session，"
                                + "父运行不阻塞等待子任务完成。",
                        cancellation);
                emitToolCall(accumulator, script, "delegate_subtask", delegateArgs(), cancellation);
                complete(accumulator, stream, request, script, StopReason.TOOL_USE, "");
                return;
            }
            emitFinalReport(accumulator, stream, request, script, DemoScenario.SUBRUN, cancellation);
            return;
        }
        ToolResultMessage fetched = DemoStructuredPayloads.lastCurrentToolResult(
                request, "get_subtask_result");
        if (fetched == null && hasTool(request, "get_subtask_result")) {
            JsonObject handle = childHandle(delegate);
            if (handle != null) {
                emitThinking(accumulator,
                        "子任务句柄已返回，我会调用 get_subtask_result 读取该子任务当前的真实状态与摘要。",
                        cancellation);
                emitToolCall(accumulator, script, "get_subtask_result", handle, cancellation);
                complete(accumulator, stream, request, script, StopReason.TOOL_USE, "");
                return;
            }
        }
        emitFinalReport(accumulator, stream, request, script, DemoScenario.SUBRUN, cancellation);
    }

    /** Inspects order attachments, calls inventory plus approval-gated refund, then returns JSON. */
    private void emitCombined(
            AssistantMessageAccumulator accumulator,
            DefaultEventStream<AssistantMessageEvent, AssistantMessage> stream,
            CompletionRequest request,
            RequestScript script,
            CancellationToken cancellation) {
        boolean structured = DemoStructuredPayloads.isStructured(request);
        boolean hasOrderTool = hasTool(request, "check_inventory") || hasTool(request, "refund_order");
        boolean hasOrderResult = DemoStructuredPayloads.currentToolResults(request).stream()
                .anyMatch(result -> "check_inventory".equals(result.toolName())
                        || "refund_order".equals(result.toolName()));
        if (!hasOrderResult && hasOrderTool) {
            emitThinking(accumulator,
                    "用户上传了订单凭证并要求分析退款。我先核对订单附件，再调用库存查询与需要人工审批的退款工具；"
                            + "结构化终答会在真实审批结果返回后生成。",
                    cancellation);
            if (hasTool(request, "check_inventory")) {
                emitToolCall(accumulator, script, "check_inventory",
                        JsonObject.builder().put("orderId", "ORD-20261221-1024").build(), cancellation);
            }
            if (hasTool(request, "refund_order")) {
                emitToolCall(accumulator, script, "refund_order",
                        refundArgs("ORD-20261221-1024", "128.00", "商品运输破损"), cancellation);
            }
            complete(accumulator, stream, request, script, StopReason.TOOL_USE, "");
            return;
        }
        if (structured) {
            JsonObject payload = DemoStructuredPayloads.validPayload(request);
            emitStructuredPayload(accumulator, stream, request, script, payload,
                    "附件、库存与退款审批的真实结果已齐备，我将按订单分析合同输出结构化终答，交由框架严格校验。",
                    cancellation);
            return;
        }
        emitFinalReport(accumulator, stream, request, script, DemoScenario.COMBINED, cancellation);
    }

    /** Emits the scenario's first thinking block and its real model-requested tool calls. */
    private void emitFirstTurn(
            AssistantMessageAccumulator accumulator,
            RequestScript script,
            DemoScenario scenario,
            CancellationToken cancellation) {
        switch (scenario) {
            case INCIDENT -> {
                emitThinking(accumulator,
                        "用户需要线上故障排查。我先并行采集 server_metrics、system_time，并按需加载 incident-triage SOP；"
                                + "下一轮会基于真实工具结果而不是预设结论生成报告。",
                        cancellation);
                emitToolCall(accumulator, script, "server_metrics", JsonObject.empty(), cancellation);
                emitToolCall(accumulator, script, "system_time", JsonObject.empty(), cancellation);
                emitToolCall(accumulator, script, "read_skill",
                        JsonObject.builder().put("name", "incident-triage").build(), cancellation);
            }
            case CALC -> {
                emitThinking(accumulator,
                        "这是一个计算与知识汇总请求。我先用安全表达式求值器计算，同时检索内置 Ja 知识库，"
                                + "再核对结果和口径。",
                        cancellation);
                emitToolCall(accumulator, script, "calculate",
                        JsonObject.builder()
                                .put("expression", DemoReportRenderer.extractExpression(script.latestUserText()))
                                .build(),
                        cancellation);
                emitToolCall(accumulator, script, "knowledge_search",
                        JsonObject.builder().put("query", script.latestUserText()).build(), cancellation);
            }
            case LONG -> {
                emitThinking(accumulator,
                        "这是一个可观察的长任务。我会启动 batch_diagnostic_job，持续接收进度更新；"
                                + "运行期间的 steer 或 follow-up 会在下一轮明确影响方案。",
                        cancellation);
                emitText(accumulator, "已启动约 2.5 秒的分步批处理，你可以在运行期间发送引导或中止任务。", cancellation);
                emitToolCall(accumulator, script, "batch_diagnostic_job",
                        JsonObject.builder().put("task", "demo-batch").build(), cancellation);
            }
            default -> throw new IllegalStateException(
                    "Scenario " + scenario + " has no tool-first turn");
        }
    }

    /** Emits final reasoning and either structured JSON (when contracted) or a Markdown report. */
    private void emitFinalReport(
            AssistantMessageAccumulator accumulator,
            DefaultEventStream<AssistantMessageEvent, AssistantMessage> stream,
            CompletionRequest request,
            RequestScript script,
            DemoScenario scenario,
            CancellationToken cancellation) {
        String thinking = finalThinking(scenario, script.guidance());
        if (DemoStructuredPayloads.isStructured(request)) {
            JsonObject payload = DemoStructuredPayloads.validPayload(request);
            emitStructuredPayload(
                    accumulator,
                    stream,
                    request,
                    script,
                    payload,
                    thinking,
                    cancellation);
            return;
        }
        emitThinking(accumulator, thinking, cancellation);
        String report = DemoReportRenderer.render(
                request, scenario, script.latestUserText(),
                script.guidance(), script.originalPrompt());
        emitText(accumulator, report, cancellation);
        complete(accumulator, stream, request, script, StopReason.STOP, report);
    }

    /** Emits one complete tool call through the standard assistant streaming protocol. */
    private void emitToolCall(
            AssistantMessageAccumulator accumulator,
            RequestScript script,
            String name,
            JsonObject arguments,
            CancellationToken cancellation) {
        cancellation.throwIfCancelled();
        String id = "demo-" + callIds.incrementAndGet() + "-" + name;
        int index = accumulator.beginToolCall(id, name);
        String rawArguments = codec.toJson(arguments);
        accumulator.appendToolCall(index, rawArguments);
        accumulator.endToolCall(index, ToolCall.of(id, name, arguments));
        cancellation.throwIfCancelled();
    }

    /** Selects the final reasoning prelude, including an explicit steering acknowledgement. */
    private static String finalThinking(DemoScenario scenario, String guidance) {
        String steering = guidance == null ? "" : " 用户刚刚发送了新的引导，我会先引用并落实它。";
        return switch (scenario) {
            case ORDER_REFUND_FLAGSHIP -> "订单查询、库存核验、用户补充、风险审核与退款结果已齐备，正在汇总最终结论。" + steering;
            case INCIDENT -> "三类工具结果已经返回。我要交叉检查指标、时间和 SOP，区分已证实事实与待验证假设。" + steering;
            case CALC -> "计算和知识检索结果已齐备，接下来汇总数值、依据与注意事项。" + steering;
            case LONG -> "批处理结果已返回，我会结合任务状态和用户最新引导调整后续方案。" + steering;
            case GENERAL -> "我会结合当前问题和会话上下文，组织简洁、结构化且可执行的回答。" + steering;
            case APPROVAL_SINGLE, APPROVAL_EXPIRY ->
                    "退款审批结果已经由框架按真实审批决定返回，我将依据实际工具结果总结，不预先假定批准或拒绝。" + steering;
            case APPROVAL_BATCH ->
                    "批量审批结果已经按原始顺序返回，我将逐项引用真实结果，明确区分已执行、被拒绝或已过期。" + steering;
            case STRUCTURED_RETRY -> "我将根据结构化合同返回 JSON 终答，交由框架严格校验。" + steering;
            case MULTIMODAL -> "我已收到真实物化后的附件内容块，将逐项汇总模态、MIME 类型与文件名。" + steering;
            case SUBRUN -> "子任务通过独立子 Session 异步执行，我将基于真实工具返回的句柄与状态进行总结。" + steering;
            case COMBINED -> "附件、库存与退款审批的真实结果已齐备，我将按订单分析合同输出结构化结论。" + steering;
            case EXTERNAL_TOOL -> "已收到前端浏览器回传的真实客户端工具结果，正在汇总上下文摘要。" + steering;
            case LARGE_OUTPUT -> "已收到大日志的卸载预览引用（含 outputId），正在总结关键信息并引导分页查看。" + steering;
            case PAUSE_DEMO -> "暂停与恢复演示的所有安全边界阶段已完成，正在汇总结果。" + steering;
            case GUARDRAIL_DEMO -> "护栏脱敏演示输出已生成，等待框架输出护栏执行真实脱敏检查。" + steering;
            case TOOL_SEARCH_DEMO -> "延迟工具已按需通过 tool_search 检索解锁并执行完成，正在汇总查询结果。" + steering;
        };
    }

    /** Streams a reasoning block in Unicode-safe chunks with a natural 15–25ms cadence. */
    private static void emitThinking(
            AssistantMessageAccumulator accumulator, String text, CancellationToken cancellation) {
        int index = accumulator.beginThinking();
        List<String> chunks = chunks(text, TEXT_CHUNK_CODE_POINTS);
        for (int chunkIndex = 0; chunkIndex < chunks.size(); chunkIndex++) {
            cancellation.throwIfCancelled();
            accumulator.appendThinking(index, chunks.get(chunkIndex));
            awaitPause(cancellation, chunkIndex);
        }
        accumulator.endThinking(index);
    }

    /** Streams visible Markdown in Unicode-safe chunks with cancellation checks between deltas. */
    private static void emitText(
            AssistantMessageAccumulator accumulator, String text, CancellationToken cancellation) {
        int index = accumulator.beginText();
        List<String> chunks = chunks(text, TEXT_CHUNK_CODE_POINTS);
        for (int chunkIndex = 0; chunkIndex < chunks.size(); chunkIndex++) {
            cancellation.throwIfCancelled();
            accumulator.appendText(index, chunks.get(chunkIndex));
            awaitPause(cancellation, chunkIndex);
        }
        accumulator.endText(index);
    }

    /** Completes the accumulator with deterministic, non-sensitive demo usage accounting. */
    private static void complete(
            AssistantMessageAccumulator accumulator,
            DefaultEventStream<AssistantMessageEvent, AssistantMessage> stream,
            CompletionRequest request,
            RequestScript script,
            StopReason reason,
            String visibleText) {
        long input = Math.max(1, request.messages().size() * 24L + script.latestUserText().length() / 4L);
        long output = Math.max(1, visibleText.length() / 4L + 24L);
        long reasoning = 12L;
        Usage usage = new Usage(input, output, 0, 0, reasoning, input + output);
        accumulator.updateUsage(usage);
        AssistantMessage message = accumulator.complete(reason, usage, "demo-" + script.scriptKey());
        accumulator.completeStream(new AssistantMessageEvent.Done(reason, message), message);
    }

    /** Resolves scenario state and the current turn from runtime metadata or message shape. */
    private RequestScript script(CompletionRequest request, String scriptKey) {
        int turn = turn(request);
        String latest = DemoStructuredPayloads.latestUserText(request.messages());
        DemoScriptState fresh = new DemoScriptState(DemoScenario.detect(latest), latest);
        DemoScriptState existing = scripts.putIfAbsent(scriptKey, fresh);
        if (existing == null) {
            existing = fresh;
            scriptOrder.add(scriptKey);
            evictOldScripts();
        }
        DemoScriptState.Snapshot snapshot = existing.update(turn, latest);
        return new RequestScript(
                scriptKey,
                snapshot.scenario(),
                turn,
                latest,
                snapshot.guidance(),
                snapshot.originalPrompt(),
                snapshot.toolBatchEmitted(),
                existing);
    }

    /**
     * Resolves the effective scenario from real request shape and behavioral intent before applying
     * the generic structured-output retry fallback.
     *
     * <p>Behavioral scenarios such as {@link DemoScenario#SUBRUN}, {@link DemoScenario#LONG},
     * {@link DemoScenario#INCIDENT}, and {@link DemoScenario#CALC} must keep their tool workflows
     * even when the default profile attaches an output contract like {@code order-analysis}.
     */
    private static DemoScenario effectiveScenario(CompletionRequest request, DemoScenario stored) {
        boolean structured = DemoStructuredPayloads.isStructured(request);
        boolean hasAttachments = !DemoStructuredPayloads.attachments(request).isEmpty();
        String contractId = DemoStructuredPayloads.contractId(request);
        String prompt = DemoStructuredPayloads.latestUserText(request.messages());
        if (structured
                && DemoStructuredPayloads.ORDER_ANALYSIS_ID.equals(contractId)
                && hasAttachments
                && DemoStructuredPayloads.mentionsOrderOrRefund(prompt)) {
            return DemoScenario.COMBINED;
        }
        if (stored == DemoScenario.ORDER_REFUND_FLAGSHIP
                || stored == DemoScenario.APPROVAL_SINGLE
                || stored == DemoScenario.APPROVAL_BATCH
                || stored == DemoScenario.APPROVAL_EXPIRY
                || stored == DemoScenario.SUBRUN
                || stored == DemoScenario.LONG
                || stored == DemoScenario.INCIDENT
                || stored == DemoScenario.CALC
                || stored == DemoScenario.EXTERNAL_TOOL
                || stored == DemoScenario.LARGE_OUTPUT
                || stored == DemoScenario.PAUSE_DEMO
                || stored == DemoScenario.GUARDRAIL_DEMO
                || stored == DemoScenario.TOOL_SEARCH_DEMO) {
            return stored;
        }
        if (structured) {
            return DemoScenario.STRUCTURED_RETRY;
        }
        if (hasAttachments) {
            return DemoScenario.MULTIMODAL;
        }
        if (stored == DemoScenario.STRUCTURED_RETRY) {
            String lower = prompt.toLowerCase(Locale.ROOT);
            return lower.contains("故障") || lower.contains("事件") || lower.contains("incident")
                    ? DemoScenario.INCIDENT
                    : DemoScenario.GENERAL;
        }
        return stored;
    }

    /** Returns whether the request is executing under the read-only {@code risk-reviewer} profile. */
    private static boolean isRiskReviewer(CompletionRequest request) {
        Object profileId = request.metadata().get("profileId");
        return profileId != null && RISK_REVIEWER_PROFILE_ID.equals(profileId.toString().strip());
    }

    /**
     * Executes the simulated {@code risk-reviewer} child workflow and always emits an explicit
     * {@code VERDICT: PASS | REVIEW_REQUIRED | REJECT} header backed by real tool evidence.
     */
    private void emitRiskReview(
            AssistantMessageAccumulator accumulator,
            DefaultEventStream<AssistantMessageEvent, AssistantMessage> stream,
            CompletionRequest request,
            RequestScript script,
            CancellationToken cancellation) {
        String prompt = script.originalPrompt() == null ? script.latestUserText() : script.originalPrompt();
        Matcher matcher = ORDER_ID_PATTERN.matcher(prompt == null ? "" : prompt);
        String orderId = matcher.find() ? matcher.group() : null;
        if (orderId != null
                && hasTool(request, "query_order")
                && DemoStructuredPayloads.lastCurrentToolResult(request, "query_order") == null) {
            emitThinking(accumulator,
                    "正在执行只读风险审核：查询订单 " + orderId + " 与库存状态以生成结构化审核结论。",
                    cancellation);
            emitToolCall(accumulator, script, "query_order",
                    JsonObject.builder().put("orderId", orderId).build(), cancellation);
            if (hasTool(request, "check_inventory")) {
                emitToolCall(accumulator, script, "check_inventory",
                        JsonObject.builder().put("orderId", orderId).build(), cancellation);
            }
            complete(accumulator, stream, request, script, StopReason.TOOL_USE, "");
            return;
        }
        if (DemoStructuredPayloads.isStructured(request)) {
            JsonObject payload = DemoStructuredPayloads.validPayload(request);
            emitStructuredPayload(accumulator, stream, request, script, payload,
                    "已完成只读风险审核，按请求合同输出结构化结论。",
                    cancellation);
            return;
        }
        ToolResultMessage orderResult = DemoStructuredPayloads.lastCurrentToolResult(request, "query_order");
        ToolResultMessage inventoryResult = DemoStructuredPayloads.lastCurrentToolResult(request, "check_inventory");
        RiskReviewVerdict verdict = evaluateRiskVerdict(orderResult, inventoryResult);
        List<String> evidence = new ArrayList<>();
        if (orderId != null) {
            evidence.add("目标订单：" + orderId);
        }
        if (orderResult != null) {
            evidence.add("query_order：" + (orderResult.isError() ? "ERROR " : "")
                    + clipText(textOf(orderResult.content()), 180));
        }
        if (inventoryResult != null) {
            evidence.add("check_inventory：" + (inventoryResult.isError() ? "ERROR " : "")
                    + clipText(textOf(inventoryResult.content()), 180));
        }
        if (evidence.isEmpty()) {
            evidence.add("缺少 query_order 与 check_inventory 只读核验证据，无法自动放行，需人工复核："
                    + clipText(prompt, 120));
        } else if (orderResult == null && inventoryResult == null) {
            evidence.add("缺少 query_order 与 check_inventory 只读核验证据，无法自动放行，需人工复核");
        }
        StringBuilder report = new StringBuilder()
                .append("VERDICT: ").append(verdict.name()).append('\n')
                .append("风险审核结论：").append(verdictLabel(verdict)).append('\n')
                .append("审核依据：\n");
        for (String line : evidence) {
            report.append("- ").append(line).append('\n');
        }
        String text = report.toString().strip();
        emitThinking(accumulator, "已核验只读工具证据，输出明确风险审核结论 VERDICT: " + verdict.name() + "。", cancellation);
        emitText(accumulator, text, cancellation);
        complete(accumulator, stream, request, script, StopReason.STOP, text);
    }

    /** Derives the typed risk verdict from real read-only tool results without fabricating PASS. */
    private static RiskReviewVerdict evaluateRiskVerdict(
            ToolResultMessage orderResult, ToolResultMessage inventoryResult) {
        if (orderResult == null && inventoryResult == null) {
            return RiskReviewVerdict.REVIEW_REQUIRED;
        }
        if ((orderResult != null && orderResult.isError())
                || (inventoryResult != null && inventoryResult.isError())) {
            return RiskReviewVerdict.REVIEW_REQUIRED;
        }
        String combined = ((orderResult == null ? "" : textOf(orderResult.content()))
                + " "
                + (inventoryResult == null ? "" : textOf(inventoryResult.content())))
                .toUpperCase(Locale.ROOT);
        if (combined.contains("HIGH_RISK")
                || combined.contains("\"RISKLEVEL\":\"HIGH\"")
                || combined.contains("\"RISKLEVEL\": \"HIGH\"")
                || combined.contains("FRAUD")
                || combined.contains("REJECTED")
                || combined.contains("BLOCKED")) {
            return RiskReviewVerdict.REJECT;
        }
        if (combined.contains("REVIEW_REQUIRED")
                || combined.contains("MEDIUM_RISK")
                || combined.contains("\"RISKLEVEL\":\"MEDIUM\"")
                || combined.contains("\"RISKLEVEL\": \"MEDIUM\"")
                || combined.contains("OUT_OF_STOCK")) {
            return RiskReviewVerdict.REVIEW_REQUIRED;
        }
        return RiskReviewVerdict.PASS;
    }

    /** Returns the operator-facing label matching a {@link RiskReviewVerdict}. */
    private static String verdictLabel(RiskReviewVerdict verdict) {
        return switch (verdict) {
            case PASS -> "低风险，允许继续进入人工退款审批";
            case REVIEW_REQUIRED -> "存在待核验风险，需人工复核后才能发起退款";
            case REJECT -> "高风险，拒绝自动发起退款";
        };
    }

    /** Clips plain evidence strings cleanly by code point. */
    private static String clipText(String value, int maximum) {
        String safe = value == null ? "" : value.replaceAll("\\s+", " ").strip();
        if (safe.codePointCount(0, safe.length()) <= maximum) {
            return safe;
        }
        return safe.substring(0, safe.offsetByCodePoints(0, maximum)) + "…";
    }

    /** Returns a stable run key, or an isolated local key for direct provider use. */
    private String scriptKey(CompletionRequest request) {
        Object value = request.metadata().get("runId");
        return value == null || value.toString().isBlank()
                ? "local-" + localIds.incrementAndGet()
                : value.toString();
    }

    /** Reads the one-based turn metadata and falls back to detecting a completed tool batch. */
    private static int turn(CompletionRequest request) {
        Object value = request.metadata().get("turnIndex");
        if (value instanceof Number number) {
            return Math.max(1, number.intValue());
        }
        if (value != null) {
            try {
                return Math.max(1, Integer.parseInt(value.toString()));
            } catch (NumberFormatException ignored) {
                // Fall through to the message-shaped inference for direct provider callers.
            }
        }
        for (Message message : request.messages()) {
            if (message instanceof ToolResultMessage) {
                return 2;
            }
        }
        return 1;
    }

    /** Returns whether the request exposes a concrete tool definition by name. */
    private static boolean hasTool(CompletionRequest request, String name) {
        for (ToolDefinition tool : request.tools()) {
            if (name.equals(tool.name())) {
                return true;
            }
        }
        return false;
    }

    /** Builds refund_order arguments with an exact decimal amount and optional refund method. */
    private static JsonObject refundArgs(
            String orderId, String amount, String reason, String refundMethod) {
        JsonObject.Builder builder = JsonObject.builder()
                .put("orderId", orderId)
                .put("amount", JsonNumber.of(new BigDecimal(amount)))
                .put("reason", reason);
        if (refundMethod != null && !refundMethod.isBlank()) {
            builder.put("refundMethod", refundMethod);
        }
        return builder.build();
    }

    /** Builds refund_order arguments without an explicit refund method for legacy scenarios. */
    private static JsonObject refundArgs(String orderId, String amount, String reason) {
        return refundArgs(orderId, amount, reason, null);
    }

    /** Builds a deterministic subtask request matching Ja 1.0 {@code DelegateSubtaskTool} schema. */
    private static JsonObject delegateArgs() {
        return JsonObject.builder()
                .put("profileId", "risk-reviewer")
                .put("task", "分析订单数据库查询性能与索引健康状态，列出主要风险与优化建议")
                .put("backgroundSummary", "来自父会话的独立分析请求")
                .put("inheritContext", true)
                .build();
    }

    /** Extracts the child run identifier from a {@code delegate_subtask} JSON result. */
    private String extractChildRunId(ToolResultMessage delegate) {
        JsonObject handle = childHandle(delegate);
        return handle == null ? null : handle.getString("childRunId");
    }

    /**
     * Parses canonical JSON {@code refundReason} and optional {@code refundMethod} from an {@code
     * ask_user} tool result without silently fabricating a default reason.
     */
    private RefundInput extractRefundInput(ToolResultMessage askResult) {
        if (askResult == null || askResult.isError()) {
            return new RefundInput(null, null, "未收到有效的 ask_user 补充信息，请操作员提供退款原因（refundReason）。");
        }
        String raw = textOf(askResult.content());
        if (raw == null || !raw.stripLeading().startsWith("{")) {
            return new RefundInput(null, null, "ask_user 返回结果不是合法 JSON，无法解析 refundReason。");
        }
        JsonObject parsed;
        try {
            parsed = codec.parseObject(raw);
        } catch (RuntimeException error) {
            return new RefundInput(null, null, "ask_user JSON 解析失败，请操作员重新提交退款原因（refundReason）。");
        }
        String reason = stringValue(parsed, "refundReason");
        if (reason == null || reason.isBlank()) {
            return new RefundInput(null, null, "退款原因（refundReason）为空，请操作员明确填写后再发起退款。");
        }
        String methodRaw = stringValue(parsed, "refundMethod");
        String method = null;
        if (methodRaw != null && !methodRaw.isBlank()) {
            String normalized = methodRaw.strip().toUpperCase(Locale.ROOT);
            if (!"ORIGINAL_PAYMENT".equals(normalized) && !"STORE_CREDIT".equals(normalized)) {
                return new RefundInput(
                        null,
                        null,
                        "不支持的退款方式（refundMethod=" + normalized
                                + "），仅支持 ORIGINAL_PAYMENT 或 STORE_CREDIT。");
            }
            method = normalized;
        }
        return new RefundInput(reason.strip(), method, null);
    }

    /**
     * Validates that the {@code risk-reviewer} subtask completed without timeout and emitted an
     * explicit, unambiguous {@link RiskReviewVerdict#PASS} before allowing {@code refund_order}.
     *
     * <p>A completed child carrying {@code REVIEW_REQUIRED}, {@code REJECT}, conflicting directives,
     * or no explicit verdict is strictly blocked so misleading "passed" messages are never emitted.
     */
    RiskReviewResult validateRiskReview(
            ToolResultMessage delegate, ToolResultMessage waitResult) {
        if (delegate == null || delegate.isError()) {
            return RiskReviewResult.blocked(
                    RiskReviewVerdict.REVIEW_REQUIRED,
                    "风险审核子任务派生失败，已阻止发起退款并转为人工复核。");
        }
        String expectedChildRunId = extractChildRunId(delegate);
        if (expectedChildRunId == null || expectedChildRunId.isBlank()) {
            return RiskReviewResult.blocked(
                    RiskReviewVerdict.REVIEW_REQUIRED,
                    "缺少风险审核子任务句柄（childRunId），已阻止发起退款。");
        }
        if (waitResult == null || waitResult.isError()) {
            return RiskReviewResult.blocked(
                    RiskReviewVerdict.REVIEW_REQUIRED,
                    "风险审核子任务等待失败或未返回结果，已阻止发起退款。");
        }
        String raw = textOf(waitResult.content());
        if (raw == null || !raw.stripLeading().startsWith("{")) {
            return RiskReviewResult.blocked(
                    RiskReviewVerdict.REVIEW_REQUIRED,
                    "wait_subtasks 返回非 JSON 结果，无法核验风险审核结论，已阻止发起退款。");
        }
        JsonObject parsed;
        try {
            parsed = codec.parseObject(raw);
        } catch (RuntimeException error) {
            return RiskReviewResult.blocked(
                    RiskReviewVerdict.REVIEW_REQUIRED,
                    "wait_subtasks 结果 JSON 解析失败，无法核验风险审核结论，已阻止发起退款。");
        }
        if (!(parsed.get("timedOut") instanceof JsonBoolean timedOut) || timedOut.value()) {
            return RiskReviewResult.blocked(
                    RiskReviewVerdict.REVIEW_REQUIRED,
                    "风险审核子任务（" + expectedChildRunId + "）等待超时，已阻止发起退款。");
        }
        JsonArray outcomes = parsed.getArray("outcomes");
        if (outcomes == null || outcomes.size() == 0) {
            return RiskReviewResult.blocked(
                    RiskReviewVerdict.REVIEW_REQUIRED,
                    "风险审核子任务（" + expectedChildRunId + "）未返回任何审核结果，已阻止发起退款。");
        }
        for (JsonValue item : outcomes.values()) {
            if (!(item instanceof JsonObject outcome)) {
                continue;
            }
            if (!expectedChildRunId.equals(stringValue(outcome, "childRunId"))) {
                continue;
            }
            String state = stringValue(outcome, "state");
            if (!"COMPLETED".equals(state)) {
                String error = stringValue(outcome, "errorMessage");
                String detail = error == null || error.isBlank() ? "" : "：" + error.strip();
                return RiskReviewResult.blocked(
                        RiskReviewVerdict.REVIEW_REQUIRED,
                        "风险审核子任务（" + expectedChildRunId + "）未完成，当前状态="
                                + (state == null ? "UNKNOWN" : state) + detail + "，已阻止发起退款。");
            }
            String summary = stringValue(outcome, "summaryText");
            if (summary == null || summary.isBlank()) {
                summary = stringValue(outcome, "summary");
            }
            if (summary == null || summary.isBlank()) {
                return RiskReviewResult.blocked(
                        RiskReviewVerdict.REVIEW_REQUIRED,
                        "风险审核子任务（" + expectedChildRunId + "）缺少审核意见摘要，已阻止发起退款。");
            }
            String normalizedSummary = summary.strip();
            RiskReviewVerdict verdict = parseRiskReviewVerdict(normalizedSummary);
            if (verdict == null) {
                return RiskReviewResult.blocked(
                        RiskReviewVerdict.REVIEW_REQUIRED,
                        "风险审核子任务（" + expectedChildRunId
                                + "）缺少明确或无冲突的 VERDICT（需为 PASS / REVIEW_REQUIRED / REJECT），"
                                + "已阻止发起退款并转为人工复核。摘要：" + clipText(normalizedSummary, 240));
            }
            return switch (verdict) {
                case PASS -> RiskReviewResult.passed(normalizedSummary);
                case REVIEW_REQUIRED -> RiskReviewResult.blocked(
                        RiskReviewVerdict.REVIEW_REQUIRED,
                        "风险审核结论为 REVIEW_REQUIRED（需人工复核），未自动发起退款。证据："
                                + clipText(normalizedSummary, 300));
                case REJECT -> RiskReviewResult.blocked(
                        RiskReviewVerdict.REJECT,
                        "风险审核结论为 REJECT（拒绝），已阻止发起退款。证据："
                                + clipText(normalizedSummary, 300));
            };
        }
        return RiskReviewResult.blocked(
                RiskReviewVerdict.REVIEW_REQUIRED,
                "wait_subtasks 结果中未找到目标风险审核子任务（" + expectedChildRunId + "），已阻止发起退款。");
    }

    /** Strictly parses {@code PASS}, {@code REVIEW_REQUIRED}, or {@code REJECT} from child summary. */
    private RiskReviewVerdict parseRiskReviewVerdict(String summary) {
        if (summary == null || summary.isBlank()) {
            return null;
        }
        String trimmed = summary.strip();
        if (trimmed.startsWith("{")) {
            try {
                JsonObject parsed = codec.parseObject(trimmed);
                String rawVerdict = stringValue(parsed, "verdict");
                return parseVerdictToken(rawVerdict);
            } catch (RuntimeException ignored) {
                // Fall through to directive parsing.
            }
        }
        Matcher matcher = VERDICT_DIRECTIVE.matcher(trimmed);
        RiskReviewVerdict found = null;
        while (matcher.find()) {
            RiskReviewVerdict candidate = parseVerdictToken(matcher.group(1));
            if (candidate == null) {
                return null;
            }
            if (found != null && found != candidate) {
                return null;
            }
            found = candidate;
        }
        return found;
    }

    /** Maps an exact verdict token without accepting fuzzy substrings. */
    private static RiskReviewVerdict parseVerdictToken(String token) {
        if (token == null || token.isBlank()) {
            return null;
        }
        return switch (token.strip().toUpperCase(Locale.ROOT)) {
            case "PASS" -> RiskReviewVerdict.PASS;
            case "REVIEW_REQUIRED" -> RiskReviewVerdict.REVIEW_REQUIRED;
            case "REJECT" -> RiskReviewVerdict.REJECT;
            default -> null;
        };
    }

    /** Emits an explicit escalation response when user input or risk review blocks refunding. */
    private void emitBlockedFlagship(
            AssistantMessageAccumulator accumulator,
            DefaultEventStream<AssistantMessageEvent, AssistantMessage> stream,
            CompletionRequest request,
            RequestScript script,
            String status,
            String reason,
            String refundMethod,
            CancellationToken cancellation) {
        if (DemoStructuredPayloads.isStructured(request)) {
            JsonObject payload = DemoStructuredPayloads.blockedOrderAnalysisPayload(
                    request, status, reason, refundMethod);
            emitStructuredPayload(accumulator, stream, request, script, payload, reason, cancellation);
            return;
        }
        StringBuilder message = new StringBuilder()
                .append("## 退款已暂停（未发起 refund_order）\n\n")
                .append("- **状态**：`").append(status).append("`\n")
                .append("- **原因**：").append(reason).append('\n');
        if (refundMethod != null && !refundMethod.isBlank()) {
            message.append("- **退款方式**：`").append(refundMethod).append("`\n");
        }
        message.append("\n请补充所需信息或完成人工风险复核后再重新发起退款审批。\n");
        emitThinking(accumulator, reason, cancellation);
        emitText(accumulator, message.toString(), cancellation);
        complete(accumulator, stream, request, script, StopReason.STOP, message.toString());
    }

    /** Safely reads a string field without throwing when the JSON type does not match. */
    private static String stringValue(JsonObject object, String field) {
        if (object == null) {
            return null;
        }
        return object.get(field) instanceof JsonString text ? text.value() : null;
    }

    /** Parsed operator supplement from {@code ask_user}. */
    private record RefundInput(String reason, String method, String error) {
    }

    /** Explicit risk-review verdict emitted by {@code risk-reviewer} and enforced by the flagship loop. */
    enum RiskReviewVerdict {
        PASS,
        REVIEW_REQUIRED,
        REJECT
    }

    /** Outcome of validating {@code risk-reviewer} subtask execution before refunding. */
    record RiskReviewResult(RiskReviewVerdict verdict, String summary, String blockReason) {
        boolean passed() {
            return verdict == RiskReviewVerdict.PASS;
        }

        private static RiskReviewResult passed(String summary) {
            return new RiskReviewResult(RiskReviewVerdict.PASS, summary, null);
        }

        private static RiskReviewResult blocked(RiskReviewVerdict verdict, String reason) {
            return new RiskReviewResult(verdict, null, reason);
        }
    }

    /** Extracts childSessionId and childRunId from a real delegate_subtask result. */
    private JsonObject childHandle(ToolResultMessage delegate) {
        if (delegate.isError()) {
            return null;
        }
        try {
            JsonObject parsed = codec.parseObject(textOf(delegate.content()));
            String childSessionId = parsed.getString("childSessionId");
            String childRunId = parsed.getString("childRunId");
            if (childSessionId == null
                    || childSessionId.isBlank()
                    || childRunId == null
                    || childRunId.isBlank()) {
                return null;
            }
            return JsonObject.builder()
                    .put("childSessionId", childSessionId)
                    .put("childRunId", childRunId)
                    .build();
        } catch (RuntimeException error) {
            return null;
        }
    }

    /** Concatenates only visible text blocks; images and opaque signatures are not rendered. */
    private static String textOf(List<ContentBlock> content) {
        StringBuilder text = new StringBuilder();
        content.stream()
                .filter(TextContent.class::isInstance)
                .map(TextContent.class::cast)
                .forEach(block -> text.append(block.text()));
        return text.toString();
    }

    /** Splits text by code point so a delta never cuts a surrogate pair. */
    private static List<String> chunks(String text, int maximumCodePoints) {
        String value = text == null || text.isEmpty() ? " " : text;
        List<String> result = new ArrayList<>();
        int offset = 0;
        while (offset < value.length()) {
            int count = Math.min(maximumCodePoints, value.codePointCount(offset, value.length()));
            int end = value.offsetByCodePoints(offset, count);
            result.add(value.substring(offset, end));
            offset = end;
        }
        return result;
    }

    /** Waits a cancellable delay between pause-demo stages so safe-boundary pauses feel responsive. */
    private static void awaitPauseDemoDelay(CancellationToken cancellation, long millis) {
        CountDownLatch cancelled = new CountDownLatch(1);
        AutoCloseable registration = cancellation.onCancel(cancelled::countDown);
        try {
            cancelled.await(millis, TimeUnit.MILLISECONDS);
            cancellation.throwIfCancelled();
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw JaException.cancelled("Pause demo stream was interrupted", error);
        } finally {
            closeRegistration(registration);
        }
    }

    /** Waits a deterministic 15–25ms between chunks and wakes immediately on cancellation. */
    private static void awaitPause(CancellationToken cancellation, int chunkIndex) {
        long delay = 15L + Math.floorMod(chunkIndex * 7, 11);
        CountDownLatch cancelled = new CountDownLatch(1);
        AutoCloseable registration = cancellation.onCancel(cancelled::countDown);
        try {
            cancelled.await(delay, TimeUnit.MILLISECONDS);
            cancellation.throwIfCancelled();
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw JaException.cancelled("Demo stream was interrupted", error);
        } finally {
            closeRegistration(registration);
        }
    }

    /** Converts arbitrary failures to a safe terminal Ja error. */
    private static JaException normalize(Throwable error, CancellationToken cancellation) {
        if (cancellation.isCancelled()) {
            return JaException.cancelled(cancellation.reason(), error);
        }
        if (error instanceof JaException jaException) {
            return jaException;
        }
        LOGGER.warn("Demo simulated provider failed: {}", error.getClass().getSimpleName());
        return JaException.internalError("Demo simulated provider failed", error);
    }

    /** Closes a cancellation registration without replacing the scenario outcome. */
    private static void closeRegistration(AutoCloseable registration) {
        try {
            registration.close();
        } catch (Exception error) {
            LOGGER.debug("Failed to close demo cancellation registration", error);
        }
    }

    /** Bounds scenario memory while retaining the active run keys in normal operation. */
    private void evictOldScripts() {
        while (scripts.size() > MAX_REMEMBERED_RUNS) {
            String oldest = scriptOrder.poll();
            if (oldest == null) {
                return;
            }
            scripts.remove(oldest);
        }
    }

    /** Immutable request-facing scenario snapshot. */
    private record RequestScript(
            String scriptKey,
            DemoScenario scenario,
            int turn,
            String latestUserText,
            String guidance,
            String originalPrompt,
            boolean toolBatchEmitted,
            DemoScriptState state) {
    }
}
