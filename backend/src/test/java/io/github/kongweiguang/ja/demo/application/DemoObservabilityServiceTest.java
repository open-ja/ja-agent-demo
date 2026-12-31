/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.application;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import io.github.kongweiguang.ja.agent.delivery.DefaultWireEventTranslator;
import io.github.kongweiguang.ja.agent.delivery.EventDelivery;
import io.github.kongweiguang.ja.agent.delivery.InMemoryLiveEventChannel;
import io.github.kongweiguang.ja.agent.store.memory.InMemoryAgentStore;
import io.github.kongweiguang.ja.agent.tool.search.ToolSearchOptions;
import io.github.kongweiguang.ja.agent.delivery.wire.AgentEventWireCodec;
import io.github.kongweiguang.ja.ai.model.Usage;
import io.github.kongweiguang.ja.ai.spi.HttpTransport;
import io.github.kongweiguang.ja.ai.spi.RetryPolicy;
import io.github.kongweiguang.ja.ai.http.OkHttpTransport;
import io.github.kongweiguang.ja.ai.json.JacksonJsonCodec;
import io.github.kongweiguang.ja.demo.infrastructure.AuditMiddleware;
import io.github.kongweiguang.ja.demo.infrastructure.tools.DemoBackendTools;
import io.github.kongweiguang.ja.demo.infrastructure.tools.DemoRefundLedger;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ObservabilitySummary;
import io.github.kongweiguang.ja.mcp.McpExtension;
import io.github.kongweiguang.ja.observability.JaObservabilityOptions;
import io.github.kongweiguang.ja.observability.ObservabilityMiddleware;
import io.github.kongweiguang.ja.observability.micrometer.MicrometerAgentMetrics;
import io.github.kongweiguang.ja.skills.SkillCatalog;
import io.github.kongweiguang.ja.spring.autoconfigure.JaToolBeanScanner;
import io.github.kongweiguang.ja.starter.common.properties.JaProperties;
import io.micrometer.core.instrument.Counter;
import io.micrometer.core.instrument.Gauge;
import io.micrometer.core.instrument.Timer;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import java.io.IOException;
import java.math.BigDecimal;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.atomic.AtomicLong;
import java.util.stream.Stream;
import org.assertj.core.data.Offset;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.context.ConfigurableApplicationContext;
import org.springframework.mock.env.MockEnvironment;

/**
 * Verifies that the Ja 1.0 observability projection reads every Micrometer meter, computes one
 * global P95 from observation-time samples, and surfaces {@code unknownOutcomeRuns} and
 * {@code totalEstimatedCost}.
 *
 * @author kongweiguang
 */
class DemoObservabilityServiceTest {

    /** Aggregates real counters, timers, gauges, tokens, approvals, corrections, and sub-runs. */
    @Test
    void summaryReadsRealSimpleMeterRegistryMetrics() throws IOException {
        SimpleMeterRegistry registry = new SimpleMeterRegistry();
        JaObservabilityOptions options = JaObservabilityOptions.builder()
                .metricsEnabled(true)
                .histogramEnabled(true)
                .allowedProviders("openai", "anthropic", "mock", "magpie")
                .allowedToolNames("refund_order")
                .build();
        MicrometerAgentMetrics metrics = new MicrometerAgentMetrics(registry, options);
        Timer.builder(MicrometerAgentMetrics.MODEL_DURATION)
                .tags("provider", "openai", "api", "openai-completions", "outcome", "success")
                .publishPercentiles(0.95)
                .register(registry);
        Timer.builder(MicrometerAgentMetrics.MODEL_DURATION)
                .tags("provider", "openai", "api", "openai-completions", "outcome", "error")
                .publishPercentiles(0.95)
                .register(registry);
        metrics.activateRun();
        metrics.activateRun();
        metrics.suspendRun();
        metrics.recordRun("success", Duration.ofMillis(120));
        metrics.recordRun("success", Duration.ofMillis(180));
        metrics.recordRun("error", Duration.ofMillis(40));
        metrics.recordRun("cancelled", Duration.ofMillis(30));
        metrics.recordModelCall(
                "openai",
                "openai-completions",
                "success",
                Duration.ofMillis(100),
                new Usage(10, 20, 3, 4, 5, 30));
        metrics.recordModelCall(
                "openai",
                "openai-completions",
                "success",
                Duration.ofMillis(200),
                new Usage(1, 2, 1, 1, 1, 3));
        metrics.recordModelCall(
                "openai",
                "openai-completions",
                "error",
                Duration.ofMillis(300),
                Usage.ZERO);
        metrics.recordToolCall("refund_order", "success", Duration.ofMillis(20));
        metrics.recordToolCall("refund_order", "error", Duration.ofMillis(30));
        metrics.recordApprovalRequested("refund_order");
        metrics.recordApprovalResolved("approve", Duration.ofMillis(1_500));
        metrics.recordApprovalResolved("deny", Duration.ofMillis(500));
        metrics.recordApprovalResolved("expired", Duration.ofMillis(100));
        metrics.recordOutputCorrection("tool_fallback", "schema_violation");
        metrics.recordSubRun("success");
        metrics.recordSubRun("error");
        metrics.recordSubRun("cancelled");
        metrics.recordCompactionApplied(
                "manual", "deterministic", 1200L, 400L, Duration.ofMillis(35), Usage.ZERO);

        DemoLatencyRecorder latencyRecorder = new DemoLatencyRecorder();
        latencyRecorder.record(Duration.ofMillis(100));
        latencyRecorder.record(Duration.ofMillis(200));
        latencyRecorder.record(Duration.ofMillis(300));
        try (ManagerFixture fixture = new ManagerFixture(registry, latencyRecorder)) {
            DemoObservabilityService service =
                    new DemoObservabilityService(
                            registry, fixture.manager(), (ObservabilityMiddleware) null, latencyRecorder);
            ObservabilitySummary summary = service.summary();

            assertThat(summary.available()).isTrue();
            assertThat(summary.capturedAt()).isNotNull();
            // Active and waiting counts reflect authoritative durable store state rather than gauges.
            assertThat(summary.activeRuns()).isZero();
            assertThat(summary.waitingRuns()).isZero();
            assertThat(summary.unknownOutcomeRuns()).isZero();
            assertThat(summary.totalEstimatedCost()).isEqualTo("0");
            assertThat(summary.completedRuns()).isEqualTo(2L);
            assertThat(summary.failedRuns()).isEqualTo(1L);
            assertThat(summary.cancelledRuns()).isEqualTo(1L);
            assertThat(summary.modelCalls()).isEqualTo(3L);
            assertThat(summary.modelAvgLatencyMs()).isCloseTo(200.0, Offset.offset(0.001));
            assertThat(summary.modelP95LatencyMs()).isGreaterThan(200.0).isLessThanOrEqualTo(500.0);
            assertThat(summary.tokens().input()).isEqualTo(11L);
            assertThat(summary.tokens().output()).isEqualTo(22L);
            assertThat(summary.tokens().cacheRead()).isEqualTo(4L);
            assertThat(summary.tokens().cacheWrite()).isEqualTo(5L);
            assertThat(summary.tokens().reasoning()).isEqualTo(6L);
            assertThat(summary.tokens().total()).isEqualTo(33L);
            assertThat(summary.tools().success()).isEqualTo(1L);
            assertThat(summary.tools().error()).isEqualTo(1L);
            assertThat(summary.tools().denied()).isZero();
            assertThat(summary.approvals().requested()).isEqualTo(1L);
            assertThat(summary.approvals().approved()).isEqualTo(1L);
            assertThat(summary.approvals().denied()).isEqualTo(1L);
            assertThat(summary.approvals().expired()).isEqualTo(1L);
            assertThat(summary.approvals().avgWaitMs()).isCloseTo(700.0, Offset.offset(0.001));
            assertThat(summary.outputCorrections()).isEqualTo(1L);
            assertThat(summary.subRuns().total()).isEqualTo(3L);
            assertThat(summary.subRuns().completed()).isEqualTo(1L);
            assertThat(summary.subRuns().failed()).isEqualTo(1L);
            assertThat(summary.subRuns().cancelled()).isEqualTo(1L);
            assertThat(summary.recentLatenciesMs()).containsExactly(100L, 200L, 300L);
            assertThat(summary.compactionsTotal()).isEqualTo(1L);
            assertThat(summary.compactionTokensSaved()).isEqualTo(800L);
        }
    }

    /** Uses actual global samples rather than a timer's independently computed percentile. */
    @Test
    void summaryUsesIndividualSamplesInsteadOfTimerPercentiles() throws IOException {
        SimpleMeterRegistry registry = new SimpleMeterRegistry();
        Timer timer = Timer.builder(MicrometerAgentMetrics.MODEL_DURATION)
                .tag("provider", "openai")
                .tag("api", "openai-completions")
                .tag("outcome", "success")
                .publishPercentiles(0.95)
                .register(registry);
        for (long latency = 100; latency <= 500; latency += 100) {
            timer.record(Duration.ofMillis(latency));
        }
        Counter.builder(MicrometerAgentMetrics.MODEL_CALL)
                .tags("provider", "openai", "api", "openai-completions", "outcome", "success")
                .register(registry)
                .increment(5.0);
        DemoLatencyRecorder latencyRecorder = new DemoLatencyRecorder();
        for (long latency = 100; latency <= 500; latency += 100) {
            latencyRecorder.record(Duration.ofMillis(latency));
        }

        try (ManagerFixture fixture = new ManagerFixture(registry, latencyRecorder)) {
            ObservabilitySummary summary = new DemoObservabilityService(
                    registry, fixture.manager(), (ObservabilityMiddleware) null, latencyRecorder).summary();
            assertThat(summary.available()).isTrue();
            assertThat(summary.modelCalls()).isEqualTo(5L);
            assertThat(summary.modelAvgLatencyMs()).isCloseTo(300.0, Offset.offset(0.001));
            assertThat(summary.modelP95LatencyMs()).isEqualTo(500.0);
            assertThat(summary.recentLatenciesMs())
                    .containsExactly(100L, 200L, 300L, 400L, 500L);
        }
    }

    /** Verifies 99 fast A calls and one slow B call have global P95 50ms, not worst-series 5000ms. */
    @Test
    void globalP95MergesAllProviderSeriesAndSparklineUsesIndividualSamples() throws IOException {
        SimpleMeterRegistry registry = new SimpleMeterRegistry();
        Timer fast = Timer.builder(MicrometerAgentMetrics.MODEL_DURATION)
                .tag("provider", "A").register(registry);
        Timer slow = Timer.builder(MicrometerAgentMetrics.MODEL_DURATION)
                .tag("provider", "B").register(registry);
        DemoLatencyRecorder latencyRecorder = new DemoLatencyRecorder();
        slow.record(Duration.ofMillis(5_000));
        latencyRecorder.record(Duration.ofMillis(5_000));
        for (int index = 0; index < 99; index++) {
            fast.record(Duration.ofMillis(50));
            latencyRecorder.record(Duration.ofMillis(50));
        }

        try (ManagerFixture fixture = new ManagerFixture(registry, latencyRecorder)) {
            DemoObservabilityService service = new DemoObservabilityService(
                    registry, fixture.manager(), (ObservabilityMiddleware) null, latencyRecorder);
            ObservabilitySummary first = service.summary();
            ObservabilitySummary second = service.summary();

            assertThat(first.modelP95LatencyMs()).isEqualTo(50.0);
            assertThat(first.recentLatenciesMs()).hasSize(24).containsOnly(50L);
            assertThat(second.recentLatenciesMs()).isEqualTo(first.recentLatenciesMs());
        }
    }

    /** Verifies authoritative store counts override stale Micrometer active/waiting gauges. */
    @Test
    void authoritativeStoreCountsOverrideStaleActiveAndWaitingGauges() {
        SimpleMeterRegistry registry = new SimpleMeterRegistry();
        AtomicLong active = new AtomicLong(9);
        AtomicLong waiting = new AtomicLong(7);
        Gauge.builder(MicrometerAgentMetrics.RUN_ACTIVE, active, AtomicLong::doubleValue)
                .register(registry);
        Gauge.builder(MicrometerAgentMetrics.RUN_WAITING, waiting, AtomicLong::doubleValue)
                .register(registry);
        DemoRuntimeManager manager = mock(DemoRuntimeManager.class);
        when(manager.runStateCounts()).thenReturn(
                new DemoRuntimeManager.RunStateCounts(1, 3, 2, new BigDecimal("1.23")));

        ObservabilitySummary summary = new DemoObservabilityService(
                registry, manager, (ObservabilityMiddleware) null, new DemoLatencyRecorder()).summary();

        assertThat(summary.available()).isTrue();
        assertThat(summary.activeRuns()).isEqualTo(1L);
        assertThat(summary.waitingRuns()).isEqualTo(3L);
        assertThat(summary.unknownOutcomeRuns()).isEqualTo(2L);
        assertThat(summary.totalEstimatedCost()).isEqualTo("1.23");
        verify(manager, never()).activeRunCount();
        verify(manager, never()).waitingRunCount();
    }

    /** Minimal Ja 1.0 manager fixture for isolated observability tests. */
    private static final class ManagerFixture implements AutoCloseable {
        private final HttpTransport transport;
        private final McpExtension mcpExtension;
        private final DemoRuntimeManager manager;

        private ManagerFixture(SimpleMeterRegistry registry, DemoLatencyRecorder latencyRecorder) {
            DemoProperties demoProperties = new DemoProperties();
            demoProperties.setMode(RuntimeConfig.DEMO_MODE);
            demoProperties.setReadLocalPiAuth(false);
            DemoCredentialResolver credentials =
                    new DemoCredentialResolver(demoProperties, new MockEnvironment());
            InMemoryAgentStore store = new InMemoryAgentStore();
            InMemoryLiveEventChannel liveChannel = new InMemoryLiveEventChannel();
            EventDelivery delivery = new EventDelivery(
                    store, liveChannel, new DefaultWireEventTranslator(new AgentEventWireCodec(new JacksonJsonCodec())));
            DemoRefundLedger ledger = new DemoRefundLedger();
            DemoBackendTools backendTools = new DemoBackendTools(null, ledger);
            AuditMiddleware auditMiddleware = new AuditMiddleware(registry, latencyRecorder);
            transport = new OkHttpTransport();
            mcpExtension = new McpExtension(List.of());
            ConfigurableApplicationContext applicationContext =
                    mock(ConfigurableApplicationContext.class);
            when(applicationContext.getBeanDefinitionNames()).thenReturn(new String[0]);
            manager = new DemoRuntimeManager(
                    store,
                    liveChannel,
                    delivery,
                    transport,
                    RetryPolicy.none(),
                    emptyProvider(),
                    credentials,
                    new JaProperties(),
                    demoProperties,
                    new JaToolBeanScanner(),
                    applicationContext,
                    emptyProvider(),
                    emptyProvider(),
                    emptyProvider(),
                    emptyProvider(),
                    emptyProvider(),
                    new SkillCatalog(),
                    mcpExtension,
                    backendTools,
                    ledger,
                    auditMiddleware,
                    emptyProvider(),
                    emptyProvider(),
                    null,
                    ToolSearchOptions.disabled());
        }

        private DemoRuntimeManager manager() {
            return manager;
        }

        @Override
        public void close() throws IOException {
            manager.close();
            mcpExtension.close();
            ((OkHttpTransport) transport).close();
        }
    }

    private static <T> ObjectProvider<T> emptyProvider() {
        @SuppressWarnings("unchecked")
        ObjectProvider<T> provider = mock(ObjectProvider.class);
        when(provider.orderedStream()).thenAnswer(invocation -> Stream.<T>empty());
        return provider;
    }
}
