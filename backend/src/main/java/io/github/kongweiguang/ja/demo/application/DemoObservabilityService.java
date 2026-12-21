/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.application;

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
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.TreeMap;
import java.util.concurrent.TimeUnit;
import java.util.function.LongSupplier;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Component;

/**
 * Aggregates real Spring Boot Actuator Micrometer meters into the Demo observability projection.
 *
 * <p>Counters, gauges, averages, tokens, tools, approvals, corrections, and sub-runs come from the
 * shared registry. Individual model-call latencies come from the observation-time recorder, which
 * provides one global nearest-rank P95 and a real sparkline independent of dashboard polling.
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

    /** Creates the summary service from Spring's real registry, middleware, and latency recorder. */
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

    /** Creates the summary service with explicit optional middleware and shared latency samples. */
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

    /** Creates the summary service without linked middleware for focused registry tests. */
    public DemoObservabilityService(MeterRegistry meterRegistry, DemoRuntimeManager runtimeManager) {
        this(meterRegistry, runtimeManager, (ObservabilityMiddleware) null);
    }

    /** Creates a focused service around a supplied observation-time latency recorder. */
    public DemoObservabilityService(
            MeterRegistry meterRegistry,
            DemoRuntimeManager runtimeManager,
            DemoLatencyRecorder latencyRecorder) {
        this(meterRegistry, runtimeManager, (ObservabilityMiddleware) null, latencyRecorder);
    }

    /**
     * Reads every Ja Micrometer meter and returns one immutable summary snapshot.
     *
     * <p>Registry or exporter failures degrade to an explicit {@code available=false} summary
     * instead of failing the Inspector request.
     */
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
            return new ObservabilitySummary(
                    true,
                    capturedAt,
                    activeRuns,
                    waitingRuns,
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
                    latencyRecorder.recentLatencies(RECENT_LATENCY_LIMIT));
        } catch (RuntimeException error) {
            return unavailable(capturedAt);
        }
    }

    /** Returns a gauge value and invokes the expensive durable fallback only when necessary. */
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

    /** Aggregates count and total milliseconds across all matching timer tag combinations. */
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

    /**
     * Merges compatible histogram buckets before selecting P95 for legacy non-event observations.
     *
     * <p>Real runtime calls use the exact individual-sample recorder above. This fallback still
     * avoids the incorrect {@code max(P95(A), P95(B))} calculation for directly registered timers.
     */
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

    /** Detects Micrometer's cumulative bucket representation before merging timer series. */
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

    /** Builds the explicit unavailable summary shape used when collection is disabled or broken. */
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
                0.0,
                0.0,
                new TokenMetricsView(0L, 0L, 0L, 0L, 0L, 0L),
                new ToolMetricsView(0L, 0L, 0L),
                new ApprovalMetricsView(0L, 0L, 0L, 0L, 0.0),
                0L,
                new SubRunMetricsView(0L, 0L, 0L, 0L),
                List.of());
    }

    /** Aggregated count and total duration over all matching tag combinations. */
    private record TimerStats(long count, double totalMs) {
    }
}
