/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.application;

import io.github.kongweiguang.ja.agent.domain.context.CompactionOutcome;
import io.github.kongweiguang.ja.agent.domain.session.CompactionDetails;
import io.github.kongweiguang.ja.agent.domain.session.CompactionPayload;
import io.github.kongweiguang.ja.ai.domain.model.Usage;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ApprovalMetricsView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ObservabilitySummary;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.SubRunMetricsView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.TokenMetricsView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ToolMetricsView;
import io.github.kongweiguang.ja.observability.application.ObservabilityMiddleware;
import io.github.kongweiguang.ja.observability.infrastructure.MicrometerAgentMetrics;
import io.micrometer.core.instrument.Counter;
import io.micrometer.core.instrument.Gauge;
import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.core.instrument.Timer;
import io.micrometer.core.instrument.distribution.CountAtBucket;
import io.micrometer.core.instrument.distribution.HistogramSnapshot;
import java.math.BigDecimal;
import java.time.Instant;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.TreeMap;
import java.util.concurrent.TimeUnit;
import java.util.function.LongSupplier;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Component;

/**
 * Aggregates Ja 1.0 Micrometer meters and authoritative store counts into the observability view.
 *
 * <p>Adds {@code unknownOutcomeRuns} and {@code totalEstimatedCost} alongside existing low-cardinality
 * run, model, token, tool, suspension/approval, correction, sub-run, and compaction metrics.
 *
 * @author kongweiguang
 */
@Component
public class DemoObservabilityService {
    private static final int RECENT_LATENCY_LIMIT = 24;

    private final MeterRegistry meterRegistry;
    private final DemoRuntimeManager runtimeManager;
    private final ObservabilityMiddleware middleware;
    private final DemoLatencyRecorder latencyRecorder;

    /** Creates the summary service from Spring's registry, middleware, and latency recorder. */
    @Autowired
    public DemoObservabilityService(
            MeterRegistry meterRegistry,
            DemoRuntimeManager runtimeManager,
            ObjectProvider<ObservabilityMiddleware> middlewareProvider,
            DemoLatencyRecorder latencyRecorder) {
        this(
                meterRegistry,
                runtimeManager,
                middlewareProvider == null ? null : middlewareProvider.getIfAvailable(),
                latencyRecorder);
    }

    /** Creates the summary service with explicit optional middleware and latency samples. */
    public DemoObservabilityService(
            MeterRegistry meterRegistry,
            DemoRuntimeManager runtimeManager,
            ObservabilityMiddleware middleware,
            DemoLatencyRecorder latencyRecorder) {
        this.meterRegistry = Objects.requireNonNull(meterRegistry, "meterRegistry");
        this.runtimeManager = Objects.requireNonNull(runtimeManager, "runtimeManager");
        this.middleware = middleware;
        this.latencyRecorder = Objects.requireNonNull(latencyRecorder, "latencyRecorder");
    }

    /** Creates an isolated service with explicit middleware and a fresh latency recorder. */
    public DemoObservabilityService(
            MeterRegistry meterRegistry,
            DemoRuntimeManager runtimeManager,
            ObservabilityMiddleware middleware) {
        this(meterRegistry, runtimeManager, middleware, new DemoLatencyRecorder());
    }

    /** Creates the summary service without linked middleware for focused tests. */
    public DemoObservabilityService(MeterRegistry meterRegistry, DemoRuntimeManager runtimeManager) {
        this(meterRegistry, runtimeManager, (ObservabilityMiddleware) null);
    }

    /** Reads every Ja Micrometer meter and returns one immutable summary snapshot. */
    public ObservabilitySummary summary() {
        Instant capturedAt = Instant.now();
        boolean middlewareMetricsEnabled =
                middleware == null || middleware.options().metricsEnabled();
        if (!middlewareMetricsEnabled) {
            return unavailable(capturedAt);
        }
        try {
            long activeRuns = gauge(
                    MicrometerAgentMetrics.RUN_ACTIVE, runtimeManager::activeRunCount);
            long waitingRuns = gauge(
                    MicrometerAgentMetrics.RUN_WAITING, runtimeManager::waitingRunCount);
            long unknownOutcomeRuns = runtimeManager.unknownOutcomeRunCount();
            BigDecimal totalEstimatedCost = runtimeManager.totalEstimatedCost();
            long completedRuns = Math.round(
                    counterSum(MicrometerAgentMetrics.RUN, "outcome", "success"));
            long failedRuns = Math.round(
                    counterSum(MicrometerAgentMetrics.RUN, "outcome", "error"));
            long cancelledRuns = Math.round(
                    counterSum(MicrometerAgentMetrics.RUN, "outcome", "cancelled"));
            long modelCalls = Math.round(
                    counterSum(MicrometerAgentMetrics.MODEL_CALL, null, null));
            TimerStats modelTimers = timerStats(
                    MicrometerAgentMetrics.MODEL_DURATION, null, null);
            double modelAvgLatencyMs = modelTimers.count() == 0
                    ? 0.0
                    : modelTimers.totalMs() / modelTimers.count();
            double modelP95LatencyMs = latencyRecorder.isEmpty()
                    ? globalHistogramP95(MicrometerAgentMetrics.MODEL_DURATION)
                    : latencyRecorder.p95Ms();

            TokenMetricsView tokens = new TokenMetricsView(
                    Math.round(counterSum(MicrometerAgentMetrics.MODEL_TOKENS, "kind", "input")),
                    Math.round(counterSum(MicrometerAgentMetrics.MODEL_TOKENS, "kind", "output")),
                    Math.round(counterSum(MicrometerAgentMetrics.MODEL_TOKENS, "kind", "cache_read")),
                    Math.round(counterSum(MicrometerAgentMetrics.MODEL_TOKENS, "kind", "cache_write")),
                    Math.round(counterSum(MicrometerAgentMetrics.MODEL_TOKENS, "kind", "reasoning")),
                    Math.round(counterSum(MicrometerAgentMetrics.MODEL_TOKENS, "kind", "total")));
            ToolMetricsView tools = new ToolMetricsView(
                    Math.round(counterSum(MicrometerAgentMetrics.TOOL_CALL, "outcome", "success")),
                    Math.round(counterSum(MicrometerAgentMetrics.TOOL_CALL, "outcome", "error")),
                    Math.round(counterSum(MicrometerAgentMetrics.TOOL_CALL, "outcome", "denied")));
            TimerStats approvalWait = timerStats(
                    MicrometerAgentMetrics.APPROVAL_WAIT_DURATION, null, null);
            double avgApprovalWaitMs = approvalWait.count() == 0
                    ? 0.0
                    : approvalWait.totalMs() / approvalWait.count();
            ApprovalMetricsView approvals = new ApprovalMetricsView(
                    Math.round(counterSum(
                            MicrometerAgentMetrics.APPROVAL_REQUESTED, null, null)),
                    Math.round(counterSum(
                            MicrometerAgentMetrics.APPROVAL_RESOLVED, "decision", "approve")),
                    Math.round(counterSum(
                            MicrometerAgentMetrics.APPROVAL_RESOLVED, "decision", "deny")),
                    Math.round(counterSum(
                            MicrometerAgentMetrics.APPROVAL_RESOLVED, "decision", "expired")),
                    avgApprovalWaitMs);
            long outputCorrections = Math.round(counterSum(
                    MicrometerAgentMetrics.OUTPUT_CORRECTION, null, null));
            SubRunMetricsView subRuns = new SubRunMetricsView(
                    Math.round(counterSum(MicrometerAgentMetrics.SUBRUN, null, null)),
                    Math.round(counterSum(MicrometerAgentMetrics.SUBRUN, "outcome", "success")),
                    Math.round(counterSum(MicrometerAgentMetrics.SUBRUN, "outcome", "error")),
                    Math.round(counterSum(MicrometerAgentMetrics.SUBRUN, "outcome", "cancelled")));
            long compactionsTotal = Math.round(
                    counterSum(MicrometerAgentMetrics.COMPACTIONS_TOTAL, null, null));
            long compactionTokensSaved = Math.round(
                    counterSum(MicrometerAgentMetrics.COMPACTIONS_TOKENS_SAVED, null, null));
            return new ObservabilitySummary(
                    true,
                    capturedAt,
                    activeRuns,
                    waitingRuns,
                    unknownOutcomeRuns,
                    completedRuns,
                    failedRuns,
                    cancelledRuns,
                    modelCalls,
                    modelAvgLatencyMs,
                    modelP95LatencyMs,
                    tokens,
                    tools,
                    approvals,
                    outputCorrections,
                    subRuns,
                    latencyRecorder.recentLatencies(RECENT_LATENCY_LIMIT),
                    compactionsTotal,
                    compactionTokensSaved,
                    totalEstimatedCost == null ? "0.00" : totalEstimatedCost.toPlainString());
        } catch (RuntimeException error) {
            return unavailable(capturedAt);
        }
    }

    /** Records a manual session compaction into the shared Ja Micrometer meters. */
    public void recordManualCompaction(CompactionOutcome outcome, String trigger) {
        if (outcome == null || !outcome.isApplied()) {
            return;
        }
        boolean metricsEnabled = middleware == null || middleware.options().metricsEnabled();
        if (!metricsEnabled) {
            return;
        }
        try {
            CompactionPayload payload = outcome.payload();
            CompactionDetails details = payload.details();
            String resolvedTrigger = details != null && details.trigger() != null
                    ? details.trigger()
                    : trigger;
            String strategy = details == null ? null : details.strategy();
            String normalizedTrigger = resolvedTrigger == null || resolvedTrigger.isBlank()
                    ? "unknown"
                    : resolvedTrigger.toLowerCase(Locale.ROOT);
            String normalizedStrategy = strategy == null || strategy.isBlank()
                    ? "unknown"
                    : strategy.toLowerCase(Locale.ROOT);
            Counter.builder(MicrometerAgentMetrics.COMPACTIONS_TOTAL)
                    .tag("trigger", normalizedTrigger)
                    .tag("strategy", normalizedStrategy)
                    .tag("outcome", "applied")
                    .register(meterRegistry)
                    .increment();
            long saved = Math.max(0L, payload.tokensBefore() - payload.tokensAfter());
            if (saved > 0L) {
                Counter.builder(MicrometerAgentMetrics.COMPACTIONS_TOKENS_SAVED)
                        .tag("trigger", normalizedTrigger)
                        .tag("strategy", normalizedStrategy)
                        .register(meterRegistry)
                        .increment(saved);
            }
            Timer.builder(MicrometerAgentMetrics.COMPACTIONS_DURATION)
                    .tag("trigger", normalizedTrigger)
                    .tag("strategy", normalizedStrategy)
                    .register(meterRegistry)
                    .record(Math.max(0L, outcome.duration().toMillis()), TimeUnit.MILLISECONDS);
            Usage summaryUsage = outcome.summaryUsage();
            if (summaryUsage != null) {
                recordSummaryTokens(normalizedTrigger, normalizedStrategy, "input", summaryUsage.inputTokens());
                recordSummaryTokens(normalizedTrigger, normalizedStrategy, "output", summaryUsage.outputTokens());
                recordSummaryTokens(normalizedTrigger, normalizedStrategy, "total", summaryUsage.totalTokens());
            }
        } catch (RuntimeException ignored) {
            // Observability must never fail a committed manual compaction.
        }
    }

    /** Records one positive summary-generation token counter without mixing with turn billing. */
    private void recordSummaryTokens(String trigger, String strategy, String kind, long value) {
        if (value > 0L) {
            Counter.builder(MicrometerAgentMetrics.COMPACTIONS_SUMMARY_TOKENS)
                    .tag("trigger", trigger)
                    .tag("strategy", strategy)
                    .tag("kind", kind)
                    .register(meterRegistry)
                    .increment(value);
        }
    }

    /** Returns a gauge value and falls back to the authoritative store query when absent. */
    private long gauge(String name, LongSupplier fallback) {
        Gauge gauge = meterRegistry.find(name).gauge();
        if (gauge != null) {
            double value = gauge.value();
            if (Double.isFinite(value)) {
                return Math.max(0L, Math.round(value));
            }
        }
        return Math.max(0L, fallback.getAsLong());
    }

    /** Sums every counter matching the meter name and optional single tag filter. */
    private double counterSum(String name, String tagKey, String tagValue) {
        double sum = 0.0;
        for (Counter counter : meterRegistry.find(name).counters()) {
            if (tagKey != null && !tagValue.equals(counter.getId().getTag(tagKey))) {
                continue;
            }
            sum += counter.count();
        }
        return sum;
    }

    /** Aggregates count and total milliseconds across matching timer series. */
    private TimerStats timerStats(String name, String tagKey, String tagValue) {
        long count = 0L;
        double totalMs = 0.0;
        for (Timer timer : meterRegistry.find(name).timers()) {
            if (tagKey != null && !tagValue.equals(timer.getId().getTag(tagKey))) {
                continue;
            }
            long timerCount = timer.count();
            if (timerCount <= 0L) {
                continue;
            }
            count += timerCount;
            totalMs += timer.totalTime(TimeUnit.MILLISECONDS);
        }
        return new TimerStats(count, totalMs);
    }

    /** Merges compatible histogram buckets before selecting nearest-rank P95. */
    private double globalHistogramP95(String name) {
        Map<Double, Double> mergedBuckets = new TreeMap<>();
        long totalCount = 0L;
        double largestMaxMs = 0.0;
        for (Timer timer : meterRegistry.find(name).timers()) {
            if (timer.count() <= 0L) {
                continue;
            }
            totalCount += timer.count();
            HistogramSnapshot snapshot = timer.takeSnapshot();
            double max = snapshot.max(TimeUnit.MILLISECONDS);
            if (Double.isFinite(max)) {
                largestMaxMs = Math.max(largestMaxMs, max);
            }
            CountAtBucket[] buckets = snapshot.histogramCounts();
            if (buckets == null || buckets.length == 0) {
                continue;
            }
            boolean cumulative = isCumulative(buckets);
            double previous = 0.0;
            for (CountAtBucket bucket : buckets) {
                double count = cumulative ? bucket.count() - previous : bucket.count();
                previous = bucket.count();
                double upperBound = bucket.bucket(TimeUnit.MILLISECONDS);
                if (count > 0.0 && Double.isFinite(upperBound) && upperBound >= 0.0) {
                    mergedBuckets.merge(upperBound, count, Double::sum);
                }
            }
        }
        if (totalCount == 0L || mergedBuckets.isEmpty()) {
            return 0.0;
        }
        double target = Math.ceil(0.95 * totalCount);
        double cumulative = 0.0;
        for (Map.Entry<Double, Double> bucket : mergedBuckets.entrySet()) {
            cumulative += bucket.getValue();
            if (cumulative >= target) {
                return bucket.getKey();
            }
        }
        return largestMaxMs;
    }

    /** Detects cumulative histogram buckets before merging timer series. */
    private static boolean isCumulative(CountAtBucket[] buckets) {
        double previous = 0.0;
        for (CountAtBucket bucket : buckets) {
            if (bucket.count() < previous) {
                return false;
            }
            previous = bucket.count();
        }
        return true;
    }

    /** Builds the explicit unavailable summary shape when metrics collection is disabled. */
    private static ObservabilitySummary unavailable(Instant capturedAt) {
        return new ObservabilitySummary(
                false,
                capturedAt,
                0L,
                0L,
                0L,
                0L,
                0L,
                0L,
                0L,
                0.0,
                0.0,
                new TokenMetricsView(0L, 0L, 0L, 0L, 0L, 0L),
                new ToolMetricsView(0L, 0L, 0L),
                new ApprovalMetricsView(0L, 0L, 0L, 0L, 0.0),
                0L,
                new SubRunMetricsView(0L, 0L, 0L, 0L),
                List.of(),
                0L,
                0L,
                "0.00");
    }

    /** Aggregated count and total duration across matching timer series. */
    private record TimerStats(long count, double totalMs) {
    }
}
