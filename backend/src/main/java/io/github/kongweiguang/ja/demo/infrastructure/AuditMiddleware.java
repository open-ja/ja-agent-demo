/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.infrastructure;

import io.github.kongweiguang.ja.agent.event.AgentEvent;
import io.github.kongweiguang.ja.agent.middleware.AgentMiddleware;
import io.github.kongweiguang.ja.agent.middleware.TurnDecision;
import io.github.kongweiguang.ja.agent.run.RunKey;
import io.github.kongweiguang.ja.agent.run.TurnContext;
import io.github.kongweiguang.ja.agent.session.SessionKey;
import io.github.kongweiguang.ja.agent.tool.AgentTool;
import io.github.kongweiguang.ja.agent.tool.ToolCallContext;
import io.github.kongweiguang.ja.agent.tool.ToolResult;
import io.github.kongweiguang.ja.ai.json.JsonObject;
import io.github.kongweiguang.ja.ai.model.Usage;
import io.github.kongweiguang.ja.ai.stream.EventSubscriber;
import io.github.kongweiguang.ja.ai.stream.SequencedEvent;
import io.github.kongweiguang.ja.demo.application.DemoLatencyRecorder;
import io.micrometer.core.instrument.Counter;
import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.core.instrument.Timer;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.slf4j.MDC;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Component;

/**
 * Observability middleware for Ja 1.0 model-turn, tool-call, latency, and {@code LoopGuard} notices.
 *
 * <p>Uses bounded low-cardinality metric tags and retains {@code LoopGuardTriggered} notices in a
 * bounded LRU map keyed by {@link RunKey} so {@code RunSnapshotView.loopGuardNotices} surfaces real
 * runtime interventions without polluting persistent history.
 *
 * @author kongweiguang
 */
@Component
public class AuditMiddleware implements AgentMiddleware {
    private static final Logger LOGGER = LoggerFactory.getLogger(AuditMiddleware.class);
    private static final int MAX_TRACKED_RUNS = 500;
    private static final int MAX_NOTICES_PER_RUN = 32;

    private final MeterRegistry metrics;
    private final DemoLatencyRecorder latencyRecorder;
    private final Map<RunKey, List<LoopGuardNotice>> loopGuardNotices = Collections.synchronizedMap(
            new LinkedHashMap<>(64, 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(Map.Entry<RunKey, List<LoopGuardNotice>> eldest) {
                    return size() > MAX_TRACKED_RUNS;
                }
            });

    /** Creates the middleware with Spring Boot's registry and shared latency recorder. */
    @Autowired
    public AuditMiddleware(MeterRegistry metrics, DemoLatencyRecorder latencyRecorder) {
        this.metrics = metrics;
        this.latencyRecorder = latencyRecorder;
    }

    /** Creates an isolated middleware for focused tests with no Spring container. */
    public AuditMiddleware(MeterRegistry metrics) {
        this(metrics, new DemoLatencyRecorder());
    }

    /** Returns immutable {@code LoopGuard} intervention notices observed for {@code runKey}. */
    public List<LoopGuardNotice> loopGuardNotices(RunKey runKey) {
        if (runKey == null) {
            return List.of();
        }
        synchronized (loopGuardNotices) {
            List<LoopGuardNotice> list = loopGuardNotices.get(runKey);
            return list == null ? List.of() : List.copyOf(list);
        }
    }

    /**
     * Removes cached notices for runs belonging to a deleted session partition.
     *
     * <p>Matched by full {@link SessionKey} so two tenants or users sharing the same {@code
     * sessionId} can never clear each other's audit notices.
     */
    public void clearSession(SessionKey sessionKey) {
        if (sessionKey == null) {
            return;
        }
        synchronized (loopGuardNotices) {
            loopGuardNotices.keySet().removeIf(key -> sessionKey.equals(key.sessionKey()));
        }
    }

    /**
     * Subscribes to real run events to record model latencies and {@code LoopGuard} interventions
     * independently of client SSE connections or metrics polling.
     */
    @Override
    public Optional<EventSubscriber<AgentEvent>> observeRun(RunKey runKey) {
        return Optional.of(new EventSubscriber<>() {
            @Override
            public void onEvent(SequencedEvent<AgentEvent> sequenced) {
                if (sequenced == null || sequenced.event() == null) {
                    return;
                }
                AgentEvent event = sequenced.event();
                if (event instanceof AgentEvent.ModelCallEnded ended) {
                    latencyRecorder.record(ended.duration());
                } else if (event instanceof AgentEvent.LoopGuardTriggered triggered) {
                    recordLoopGuardNotice(triggered);
                }
            }
        });
    }

    /** Runs after application defaults while remaining independent of business guardrails. */
    @Override
    public int order() {
        return 100;
    }

    /** Records one completed tool call without logging arguments or output payloads. */
    @Override
    public ToolResult afterToolCall(
            ToolCallContext context,
            AgentTool tool,
            JsonObject arguments,
            ToolResult result) {
        String outcome = result.isError() ? "error" : "success";
        Timer.builder("ja.demo.tool.duration")
                .description("Ja demo tool execution duration")
                .tag("tool", tool.definition().name())
                .tag("outcome", outcome)
                .register(metrics)
                .record(result.duration());
        Counter.builder("ja.demo.tool.calls")
                .description("Ja demo tool calls")
                .tag("tool", tool.definition().name())
                .tag("outcome", outcome)
                .register(metrics)
                .increment();
        try (MDC.MDCCloseable run = MDC.putCloseable("runId", context.runId());
                MDC.MDCCloseable session = MDC.putCloseable("sessionId", context.sessionId())) {
            LOGGER.debug("Tool audit tool={} outcome={} durationMs={}",
                    tool.definition().name(), outcome, result.duration().toMillis());
        }
        return result;
    }

    /** Records model latency and token usage from the Ja 1.0 {@link TurnContext#turnUsage()}. */
    @Override
    public Optional<TurnDecision> afterTurn(TurnContext context) {
        if (context.assistantMessage() == null) {
            return Optional.empty();
        }
        String provider = context.model().provider();
        String api = context.model().api();
        Timer.builder("ja.demo.model.duration")
                .description("Ja demo model turn duration")
                .tag("provider", provider)
                .tag("api", api)
                .tag("stopReason", context.assistantMessage().stopReason().name())
                .register(metrics)
                .record(context.assistantMessage().duration());
        Usage usage = context.turnUsage();
        recordTokens(provider, api, "input", usage.inputTokens());
        recordTokens(provider, api, "output", usage.outputTokens());
        recordTokens(provider, api, "reasoning", usage.reasoningTokens());
        recordTokens(provider, api, "cache_read", usage.cacheReadTokens());
        recordTokens(provider, api, "cache_write", usage.cacheWriteTokens());
        recordTokens(provider, api, "total", usage.totalTokens());
        try (MDC.MDCCloseable run = MDC.putCloseable("runId", context.runId());
                MDC.MDCCloseable session = MDC.putCloseable("sessionId", context.sessionId())) {
            LOGGER.debug("Model audit turn={} durationMs={} inputTokens={} outputTokens={}",
                    context.turnIndex(), context.assistantMessage().duration().toMillis(),
                    usage.inputTokens(), usage.outputTokens());
        }
        return Optional.empty();
    }

    /** Records one bounded {@code LoopGuardTriggered} notice for snapshot projection. */
    private void recordLoopGuardNotice(AgentEvent.LoopGuardTriggered triggered) {
        synchronized (loopGuardNotices) {
            List<LoopGuardNotice> list = loopGuardNotices.computeIfAbsent(
                    triggered.runKey(), ignored -> new ArrayList<>());
            if (list.size() >= MAX_NOTICES_PER_RUN) {
                list.removeFirst();
            }
            list.add(new LoopGuardNotice(
                    triggered.turnIndex(),
                    "LOOP_GUARD",
                    triggered.reason(),
                    triggered.action(),
                    Instant.now()));
        }
    }

    /** Increments one bounded token-category counter without creating per-run series. */
    private void recordTokens(String provider, String api, String category, long amount) {
        Counter.builder("ja.demo.model.tokens")
                .description("Ja demo provider-reported tokens")
                .tag("provider", provider)
                .tag("api", api)
                .tag("category", category)
                .register(metrics)
                .increment(amount);
    }

    /** Immutable notice emitted only when {@code LoopGuard} intervenes in a turn. */
    public record LoopGuardNotice(
            int turnIndex,
            String kind,
            String reason,
            String action,
            Instant at) {
    }
}
