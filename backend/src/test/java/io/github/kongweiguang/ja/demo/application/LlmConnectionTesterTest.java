/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.application;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import io.github.kongweiguang.ja.agent.delivery.DefaultWireEventTranslator;
import io.github.kongweiguang.ja.agent.delivery.EventDelivery;
import io.github.kongweiguang.ja.agent.delivery.InMemoryLiveEventChannel;
import io.github.kongweiguang.ja.agent.tool.ToolExecutionMode;
import io.github.kongweiguang.ja.agent.tool.search.ToolSearchOptions;
import io.github.kongweiguang.ja.agent.store.memory.InMemoryAgentStore;
import io.github.kongweiguang.ja.agent.delivery.wire.AgentEventWireCodec;
import io.github.kongweiguang.ja.ai.model.ThinkingLevel;
import io.github.kongweiguang.ja.ai.spi.HttpTransport;
import io.github.kongweiguang.ja.ai.spi.ModelProvider;
import io.github.kongweiguang.ja.ai.spi.RetryPolicy;
import io.github.kongweiguang.ja.ai.http.OkHttpTransport;
import io.github.kongweiguang.ja.ai.json.JacksonJsonCodec;
import io.github.kongweiguang.ja.demo.infrastructure.AuditMiddleware;
import io.github.kongweiguang.ja.demo.infrastructure.DemoSimulatedProvider;
import io.github.kongweiguang.ja.demo.infrastructure.tools.DemoBackendTools;
import io.github.kongweiguang.ja.demo.infrastructure.tools.DemoRefundLedger;
import io.github.kongweiguang.ja.mcp.McpExtension;
import io.github.kongweiguang.ja.skills.SkillCatalog;
import io.github.kongweiguang.ja.spring.autoconfigure.JaToolBeanScanner;
import io.github.kongweiguang.ja.starter.common.properties.JaProperties;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import java.io.IOException;
import java.time.Duration;
import java.util.Arrays;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import okhttp3.mockwebserver.Dispatcher;
import okhttp3.mockwebserver.MockResponse;
import okhttp3.mockwebserver.MockWebServer;
import okhttp3.mockwebserver.RecordedRequest;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.context.ConfigurableApplicationContext;
import org.springframework.mock.env.MockEnvironment;

/**
 * Offline route-consistency tests proving probes use one immutable snapshot across hot switches.
 *
 * @author kongweiguang
 */
class LlmConnectionTesterTest {
    private static final String OLD_KEY = "sk-test-old-route-not-real-1001";
    private static final String NEW_KEY = "sk-test-new-route-not-real-1002";

    /** Verifies a snapshot probe keeps its old route and key after the manager hot-switches. */
    @Test
    void snapshotProbeKeepsOldRouteAndCredentialAfterHotSwitch() throws Exception {
        MockWebServer oldServer = new MockWebServer();
        MockWebServer newServer = new MockWebServer();
        oldServer.start();
        newServer.start();
        TestHarness harness = new TestHarness();
        try {
            harness.manager.updateConfig(update("old-model", endpoint(oldServer), OLD_KEY));
            DemoRuntimeManager.RuntimeSnapshot oldSnapshot = harness.manager.currentSnapshot();

            harness.manager.updateConfig(update("new-model", endpoint(newServer), NEW_KEY));
            assertThat(harness.manager.currentConfig().model()).isEqualTo("new-model");

            oldServer.enqueue(probeResponse());
            LlmConnectionTester.Result oldResult = harness.tester.probe(oldSnapshot);
            assertThat(oldResult.ok()).isTrue();
            assertThat(oldResult.model()).isEqualTo("old-model");
            assertThat(oldResult.reply()).isEqualTo("OK");

            RecordedRequest oldRequest = oldServer.takeRequest(5, TimeUnit.SECONDS);
            assertThat(oldRequest).isNotNull();
            assertThat(oldRequest.getPath()).isEqualTo("/v1/chat/completions");
            assertThat(oldRequest.getHeader("Authorization")).isEqualTo("Bearer " + OLD_KEY);
            assertThat(oldRequest.getBody().readUtf8()).contains("\"model\":\"old-model\"");
            assertThat(newServer.getRequestCount()).isZero();

            newServer.enqueue(probeResponse());
            LlmConnectionTester.Result newResult = harness.tester.test();
            assertThat(newResult.ok()).isTrue();
            assertThat(newResult.model()).isEqualTo("new-model");
            assertThat(newResult.reply()).isEqualTo("OK");

            RecordedRequest newRequest = newServer.takeRequest(5, TimeUnit.SECONDS);
            assertThat(newRequest).isNotNull();
            assertThat(newRequest.getHeader("Authorization")).isEqualTo("Bearer " + NEW_KEY);
            assertThat(newRequest.getBody().readUtf8()).contains("\"model\":\"new-model\"");
            assertThat(oldServer.getRequestCount()).isEqualTo(1);
        } finally {
            harness.close();
            oldServer.shutdown();
            newServer.shutdown();
        }
    }

    /** Verifies an in-flight probe completes against its original route during a hot switch. */
    @Test
    void inFlightProbeIsUnaffectedByConcurrentHotSwitch() throws Exception {
        CountDownLatch arrived = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        AtomicReference<RecordedRequest> oldRequest = new AtomicReference<>();
        MockWebServer oldServer = new MockWebServer();
        oldServer.setDispatcher(new Dispatcher() {
            @Override
            public MockResponse dispatch(RecordedRequest request) throws InterruptedException {
                oldRequest.set(request);
                arrived.countDown();
                if (!release.await(5, TimeUnit.SECONDS)) {
                    throw new InterruptedException("Timed out waiting to release the probe response");
                }
                return probeResponse();
            }
        });
        MockWebServer newServer = new MockWebServer();
        oldServer.start();
        newServer.start();
        TestHarness harness = new TestHarness();
        ExecutorService executor = Executors.newSingleThreadExecutor();
        try {
            harness.manager.updateConfig(update("old-model", endpoint(oldServer), OLD_KEY));
            Future<LlmConnectionTester.Result> inFlight = executor.submit(harness.tester::test);
            assertThat(arrived.await(5, TimeUnit.SECONDS)).isTrue();

            harness.manager.updateConfig(update("new-model", endpoint(newServer), NEW_KEY));
            release.countDown();

            LlmConnectionTester.Result result = inFlight.get(10, TimeUnit.SECONDS);
            assertThat(result.ok()).isTrue();
            assertThat(result.model()).isEqualTo("old-model");
            assertThat(oldRequest.get().getHeader("Authorization")).isEqualTo("Bearer " + OLD_KEY);
            assertThat(oldRequest.get().getBody().readUtf8()).contains("\"model\":\"old-model\"");
            assertThat(newServer.getRequestCount()).isZero();

            newServer.enqueue(probeResponse());
            LlmConnectionTester.Result nextResult = harness.tester.test();
            assertThat(nextResult.ok()).isTrue();
            assertThat(nextResult.model()).isEqualTo("new-model");
            assertThat(newServer.takeRequest(5, TimeUnit.SECONDS).getHeader("Authorization"))
                    .isEqualTo("Bearer " + NEW_KEY);
        } finally {
            release.countDown();
            executor.shutdownNow();
            harness.close();
            oldServer.shutdown();
            newServer.shutdown();
        }
    }

    /** Verifies the probe reports ok=false when the upstream returns empty visible text. */
    @Test
    void probeReportsFailureForEmptyVisibleText() throws Exception {
        MockWebServer server = new MockWebServer();
        server.start();
        TestHarness harness = new TestHarness();
        try {
            harness.manager.updateConfig(update("empty-model", endpoint(server), OLD_KEY));
            server.enqueue(emptyTextResponse());

            LlmConnectionTester.Result result = harness.tester.test();

            assertThat(result.ok()).isFalse();
            assertThat(result.model()).isEqualTo("empty-model");
            assertThat(result.error()).contains("chat-completion");
            assertThat(result.error()).contains("stopReason");
        } finally {
            harness.close();
            server.shutdown();
        }
    }

    /** Verifies the probe reports ok=false for a truncated reasoning-only response. */
    @Test
    void probeReportsFailureForTruncatedReasoningOnlyResponse() throws Exception {
        MockWebServer server = new MockWebServer();
        server.start();
        TestHarness harness = new TestHarness();
        try {
            harness.manager.updateConfig(update("reasoning-model", endpoint(server), OLD_KEY));
            server.enqueue(truncatedReasoningResponse());

            LlmConnectionTester.Result result = harness.tester.test();

            assertThat(result.ok()).isFalse();
            assertThat(result.model()).isEqualTo("reasoning-model");
            assertThat(result.error()).contains("chat-completion");
            assertThat(result.error()).contains("LENGTH");
        } finally {
            harness.close();
            server.shutdown();
        }
    }

    private static RuntimeConfigUpdate update(String model, String endpoint, String apiKey) {
        return new RuntimeConfigUpdate(
                RuntimeConfig.LIVE_MODE,
                "magpie",
                "openai-completions",
                model,
                endpoint,
                ThinkingLevel.HIGH,
                null,
                ToolExecutionMode.PARALLEL,
                12,
                apiKey,
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                null);
    }

    private static String endpoint(MockWebServer server) {
        return server.url("/v1").toString().replaceAll("/+$", "");
    }

    private static MockResponse probeResponse() {
        return new MockResponse()
                .setResponseCode(200)
                .setHeader("Content-Type", "text/event-stream")
                .setBody(
                        "data: {\"id\":\"probe-id\",\"choices\":[{\"delta\":{\"content\":\"OK\"}}]}\n\n"
                                + "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}],"
                                + "\"usage\":{\"prompt_tokens\":3,\"completion_tokens\":2,"
                                + "\"total_tokens\":5}}\n\n"
                                + "data: [DONE]\n\n");
    }

    private static MockResponse emptyTextResponse() {
        return new MockResponse()
                .setResponseCode(200)
                .setHeader("Content-Type", "text/event-stream")
                .setBody(
                        "data: {\"id\":\"probe-id\",\"choices\":[{\"delta\":{\"content\":\"\"}}]}\n\n"
                                + "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}],"
                                + "\"usage\":{\"prompt_tokens\":3,\"completion_tokens\":0,"
                                + "\"total_tokens\":3}}\n\n"
                                + "data: [DONE]\n\n");
    }

    private static MockResponse truncatedReasoningResponse() {
        return new MockResponse()
                .setResponseCode(200)
                .setHeader("Content-Type", "text/event-stream")
                .setBody(
                        "data: {\"id\":\"probe-id\",\"choices\":[{\"delta\":{"
                                + "\"reasoning_content\":\"Let me think about this...\"}}]}\n\n"
                                + "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"length\"}],"
                                + "\"usage\":{\"prompt_tokens\":3,\"completion_tokens\":64,"
                                + "\"total_tokens\":67}}\n\n"
                                + "data: [DONE]\n\n");
    }

    @SafeVarargs
    private static <T> ObjectProvider<T> providerOf(T... beans) {
        @SuppressWarnings("unchecked")
        ObjectProvider<T> provider = mock(ObjectProvider.class);
        when(provider.orderedStream()).thenAnswer(invocation -> Arrays.stream(beans));
        return provider;
    }

    private static <T> ObjectProvider<T> emptyProvider() {
        return providerOf();
    }

    /** Minimal offline Ja 1.0 manager composition around the probe service. */
    private static final class TestHarness implements AutoCloseable {
        private final HttpTransport transport;
        private final McpExtension mcpExtension;
        private final DemoRuntimeManager manager;
        private final LlmConnectionTester tester;

        private TestHarness() {
            DemoProperties demoProperties = new DemoProperties();
            demoProperties.setMode(RuntimeConfig.DEMO_MODE);
            demoProperties.setReadLocalPiAuth(false);
            demoProperties.setConnectionTestTimeout(Duration.ofSeconds(5));
            DemoCredentialResolver credentials =
                    new DemoCredentialResolver(demoProperties, new MockEnvironment());
            InMemoryAgentStore store = new InMemoryAgentStore();
            InMemoryLiveEventChannel liveChannel = new InMemoryLiveEventChannel();
            EventDelivery delivery = new EventDelivery(
                    store, liveChannel, new DefaultWireEventTranslator(new AgentEventWireCodec(new JacksonJsonCodec())));
            DemoRefundLedger ledger = new DemoRefundLedger();
            DemoBackendTools backendTools = new DemoBackendTools(null, ledger);
            AuditMiddleware auditMiddleware = new AuditMiddleware(new SimpleMeterRegistry());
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
                    providerOf((ModelProvider) new DemoSimulatedProvider()),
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
            tester = new LlmConnectionTester(manager, demoProperties);
        }

        @Override
        public void close() throws IOException {
            manager.close();
            mcpExtension.close();
            ((OkHttpTransport) transport).close();
        }
    }
}
