/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.infrastructure;

import io.github.kongweiguang.ja.ai.domain.json.JsonObject;
import io.github.kongweiguang.ja.ai.domain.model.Usage;
import io.github.kongweiguang.ja.agent.domain.event.AgentEvent;
import io.github.kongweiguang.ja.agent.domain.middleware.AgentMiddleware;
import io.github.kongweiguang.ja.agent.domain.middleware.TurnDecision;
import io.github.kongweiguang.ja.agent.domain.run.TurnContext;
import io.github.kongweiguang.ja.agent.domain.tool.AgentTool;
import io.github.kongweiguang.ja.agent.domain.tool.ToolCallContext;
import io.github.kongweiguang.ja.agent.domain.tool.ToolResult;
import io.github.kongweiguang.ja.agent.domain.session.SessionKey;
import io.github.kongweiguang.ja.ai.domain.stream.EventSubscriber;
import io.github.kongweiguang.ja.ai.domain.stream.SequencedEvent;
import io.github.kongweiguang.ja.demo.application.DemoLatencyRecorder;
import io.micrometer.core.instrument.Counter;
import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.core.instrument.Timer;
import java.util.Optional;
import org.springframework.beans.factory.annotation.Autowired;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.slf4j.MDC;
import org.springframework.stereotype.Component;

/**
 * Observability middleware for model-turn and tool-call latency and token accounting.
 *
 * <p>Ja supplies monotonic durations, so this middleware keeps no call-state map and cannot leak
 * entries when a run is cancelled. Metrics use bounded tags only; run and session ids appear only
 * in debug logging MDC, never as Prometheus tag cardinality.
 *
 * @author kongweiguang
 */
@Component
public class AuditMiddleware implements AgentMiddleware {
    private static final Logger LOGGER = LoggerFactory.getLogger(AuditMiddleware.class);

    private final MeterRegistry metrics;
    private final DemoLatencyRecorder latencyRecorder;

    /** Creates the middleware with Spring Boot's registry and the shared observation-time recorder. */
    @Autowired
    public AuditMiddleware(MeterRegistry metrics, DemoLatencyRecorder latencyRecorder) {
        this.metrics = metrics;
        this.latencyRecorder = latencyRecorder;
    }

    /** Creates an isolated middleware for focused tests with no Spring container. */
    public AuditMiddleware(MeterRegistry metrics) {
        this(metrics, new DemoLatencyRecorder());
    }

    /**
     * Captures each completed logical model call directly from the run event stream.
     *
     * <p>This path is independent of metrics-panel polling and retains individual attempts rather
     * than turn averages, including retries and calls from different provider series.
     */
    @Override
    public Optional<EventSubscriber<AgentEvent>> observeRun(SessionKey key, String runId) {
        return Optional.of(new EventSubscriber<>() {
            @Override
            public void onEvent(SequencedEvent<AgentEvent> sequenced) {
                if (sequenced != null
                        && sequenced.event() instanceof AgentEvent.ModelCallEnded ended) {
                    latencyRecorder.record(ended.duration());
                }
            }
        });
    }

    /** Runs after application request defaults while remaining independent of business guardrails. */
    @Override
    public int order() {
        return 100;
    }

    /**
     * Records one completed tool call using the executor's own duration and preserves the result.
     *
     * <p>Arguments and output are intentionally excluded from tags and logs because either may
     * contain user data or credentials.
     */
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

    /** Records model latency and all provider-reported token categories after each complete turn. */
    @Override
    public Optional<TurnDecision> afterTurn(TurnContext context) {
        String provider = context.model().provider();
        String api = context.model().api();
        Timer.builder("ja.demo.model.duration")
                .description("Ja demo model turn duration")
                .tag("provider", provider)
                .tag("api", api)
                .tag("stopReason", context.assistantMessage().stopReason().name())
                .register(metrics)
                .record(context.assistantMessage().duration());
        Usage usage = context.usage();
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

    /** Increments one bounded token-category counter without creating per-run time series. */
    private void recordTokens(String provider, String api, String category, long amount) {
        Counter.builder("ja.demo.model.tokens")
                .description("Ja demo provider-reported tokens")
                .tag("provider", provider)
                .tag("api", api)
                .tag("category", category)
                .register(metrics)
                .increment(amount);
    }
}
