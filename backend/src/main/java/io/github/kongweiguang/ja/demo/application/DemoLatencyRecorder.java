/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.application;

import java.time.Duration;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import org.springframework.stereotype.Component;

/**
 * Bounded observation-time buffer of individual model-call latencies across every provider series.
 *
 * <p>Samples are recorded from actual {@code ModelCallEnded} events, not UI polling deltas. The
 * same global sample set drives nearest-rank P95 and the recent sparkline, so a low-volume slow
 * provider cannot be promoted to the aggregate P95 merely because it has a separate timer.
 *
 * @author kongweiguang
 */
@Component
public class DemoLatencyRecorder {
    /** Maximum retained individual observations; older samples are evicted in arrival order. */
    public static final int CAPACITY = 256;

    private final ArrayDeque<Double> samples = new ArrayDeque<>(CAPACITY);

    /** Records one actual model-call duration at event-observation time. */
    public synchronized void record(Duration duration) {
        if (duration == null) {
            return;
        }
        // Avoid Duration.toNanos overflow for defensively supplied extreme durations.
        record(duration.getSeconds() * 1_000.0 + duration.getNano() / 1_000_000.0);
    }

    /** Records one non-negative millisecond observation with bounded retention. */
    public synchronized void record(double latencyMs) {
        if (!Double.isFinite(latencyMs)) {
            return;
        }
        if (samples.size() == CAPACITY) {
            samples.removeFirst();
        }
        samples.addLast(Math.max(0.0, latencyMs));
    }

    /** Returns whether at least one actual model-call observation has been retained. */
    public synchronized boolean isEmpty() {
        return samples.isEmpty();
    }

    /** Computes nearest-rank P95 over the single global distribution, never per-timer maxima. */
    public synchronized double p95Ms() {
        if (samples.isEmpty()) {
            return 0.0;
        }
        List<Double> ordered = new ArrayList<>(samples);
        ordered.sort(Comparator.naturalOrder());
        int rank = (int) Math.ceil(0.95 * ordered.size());
        return ordered.get(Math.max(0, rank - 1));
    }

    /** Returns up to {@code limit} newest individual samples in chronological order. */
    public synchronized List<Long> recentLatencies(int limit) {
        if (limit <= 0 || samples.isEmpty()) {
            return List.of();
        }
        List<Double> ordered = new ArrayList<>(samples);
        int from = Math.max(0, ordered.size() - limit);
        List<Long> result = new ArrayList<>(ordered.size() - from);
        for (Double sample : ordered.subList(from, ordered.size())) {
            result.add(Math.round(sample));
        }
        return List.copyOf(result);
    }
}
