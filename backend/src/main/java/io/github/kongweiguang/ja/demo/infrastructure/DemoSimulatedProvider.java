/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.infrastructure;

import io.github.kongweiguang.ja.ai.domain.error.JaException;
import io.github.kongweiguang.ja.ai.domain.json.JsonCodec;
import io.github.kongweiguang.ja.ai.domain.json.JsonObject;
import io.github.kongweiguang.ja.ai.domain.model.AssistantMessage;
import io.github.kongweiguang.ja.ai.domain.model.CompletionRequest;
import io.github.kongweiguang.ja.ai.domain.model.Message;
import io.github.kongweiguang.ja.ai.domain.model.StopReason;
import io.github.kongweiguang.ja.ai.domain.model.TextContent;
import io.github.kongweiguang.ja.ai.domain.model.ToolCall;
import io.github.kongweiguang.ja.ai.domain.model.ToolResultMessage;
import io.github.kongweiguang.ja.ai.domain.model.Usage;
import io.github.kongweiguang.ja.ai.domain.model.UserMessage;
import io.github.kongweiguang.ja.ai.domain.spi.ModelProvider;
import io.github.kongweiguang.ja.ai.domain.stream.AssistantMessageEvent;
import io.github.kongweiguang.ja.ai.domain.stream.CancellationToken;
import io.github.kongweiguang.ja.ai.domain.stream.CancellationTokenSource;
import io.github.kongweiguang.ja.ai.domain.stream.DefaultEventStream;
import io.github.kongweiguang.ja.ai.domain.stream.EventStream;
import io.github.kongweiguang.ja.ai.infrastructure.json.JacksonJsonCodec;
import io.github.kongweiguang.ja.ai.infrastructure.provider.AssistantMessageAccumulator;
import java.util.ArrayList;
import java.util.List;
import java.util.Objects;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * High-fidelity, credential-free {@link ModelProvider} for the executable demo.
 *
 * <p>Each request gets an isolated accumulator and cancellation scope. Scenario state is keyed by
 * the runtime's run id only to remember the original scenario across tool and steering turns; all
 * emitted content and tool arguments remain request-local. Real tool results are read from the
 * next completion request, so the second turn is a genuine Agent loop rather than a canned SSE
 * response.
 *
 * @author kongweiguang
 */
public final class DemoSimulatedProvider implements ModelProvider {
    public static final String API = "demo-sim";
    private static final Logger LOGGER = LoggerFactory.getLogger(DemoSimulatedProvider.class);
    private static final int MAX_REMEMBERED_RUNS = 256;
    private static final int TEXT_CHUNK_CODE_POINTS = 32;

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
     * Starts a scenario on a virtual thread and returns its replayable event stream immediately.
     *
     * <p>No global script queue is used: concurrent sessions cannot consume one another's steps.
     */
    @Override
    public EventStream<AssistantMessageEvent, AssistantMessage> stream(
            CompletionRequest request, CancellationToken cancellation) {
        Objects.requireNonNull(request, "request");
        Objects.requireNonNull(cancellation, "cancellation");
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
        Thread.startVirtualThread(() -> execute(request, scriptKey, requestCancellation, parentRegistration, stream));
        return stream;
    }

    /** Executes one isolated scenario and always publishes exactly one terminal stream outcome. */
    private void execute(
            CompletionRequest request,
            String scriptKey,
            CancellationTokenSource cancellation,
            AutoCloseable parentRegistration,
            DefaultEventStream<AssistantMessageEvent, AssistantMessage> stream) {
        AssistantMessageAccumulator accumulator = new AssistantMessageAccumulator(request, stream);
        try {
            cancellation.throwIfCancelled();
            accumulator.start();
            RequestScript script = script(request, scriptKey);
            if (script.turn() == 1 && script.scenario() != DemoScenario.GENERAL) {
                emitFirstTurn(accumulator, script, cancellation);
                complete(accumulator, stream, request, script, StopReason.TOOL_USE, "");
            } else {
                String thinking = finalThinking(script);
                emitThinking(accumulator, thinking, cancellation);
                String report = DemoReportRenderer.render(
                        request, script.scenario(), script.latestUserText(),
                        script.guidance(), script.originalPrompt());
                emitText(accumulator, report, cancellation);
                complete(accumulator, stream, request, script, StopReason.STOP, report);
            }
        } catch (Throwable error) {
            JaException failure = normalize(error, cancellation);
            AssistantMessage message = accumulator.error(failure);
            stream.fail(new AssistantMessageEvent.Error(message.stopReason(), message, failure), failure);
        } finally {
            closeRegistration(parentRegistration);
            cancellation.close();
        }
    }

    /** Emits the scenario's first thinking block and its real model-requested tool calls. */
    private void emitFirstTurn(
            AssistantMessageAccumulator accumulator,
            RequestScript script,
            CancellationToken cancellation) {
        switch (script.scenario()) {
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
                emitToolCall(accumulator, script, "calculator",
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
            case GENERAL -> throw new IllegalStateException("General scenario has no tool-first turn");
        }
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
    private static String finalThinking(RequestScript script) {
        String steering = script.guidance() == null ? "" : " 用户刚刚发送了新的引导，我会先引用并落实它。";
        return switch (script.scenario()) {
            case INCIDENT -> "三类工具结果已经返回。我要交叉检查指标、时间和 SOP，区分已证实事实与待验证假设。" + steering;
            case CALC -> "计算和知识检索结果已齐备，接下来汇总数值、依据与注意事项。" + steering;
            case LONG -> "批处理结果已返回，我会结合任务状态和用户最新引导调整后续方案。" + steering;
            case GENERAL -> "我会结合当前问题和会话上下文，组织简洁、结构化且可执行的回答。" + steering;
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
        stream.complete(new AssistantMessageEvent.Done(reason, message), message);
    }

    /** Resolves scenario state and the current turn from runtime metadata or message shape. */
    private RequestScript script(CompletionRequest request, String scriptKey) {
        int turn = turn(request);
        String latest = latestUserText(request.messages());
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
                snapshot.originalPrompt());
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

    /** Finds the latest user text while ignoring system and tool messages. */
    private static String latestUserText(List<Message> messages) {
        for (int index = messages.size() - 1; index >= 0; index--) {
            if (messages.get(index) instanceof UserMessage user) {
                return textOf(user.content());
            }
        }
        return "hello";
    }

    /** Concatenates only visible text blocks; images and opaque signatures are not rendered. */
    private static String textOf(List<io.github.kongweiguang.ja.ai.domain.model.ContentBlock> content) {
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
            String originalPrompt) {
    }

}
