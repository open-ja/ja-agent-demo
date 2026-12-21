/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.application;

import static org.assertj.core.api.Assertions.assertThat;

import io.github.kongweiguang.ja.agent.domain.run.AgentResult;
import io.github.kongweiguang.ja.agent.domain.run.AgentRun;
import io.github.kongweiguang.ja.agent.domain.run.RunState;
import io.github.kongweiguang.ja.agent.domain.session.SessionKey;
import io.github.kongweiguang.ja.agent.infrastructure.store.InMemorySessionStore;
import io.github.kongweiguang.ja.ai.domain.model.CompletionRequest;
import io.github.kongweiguang.ja.ai.domain.model.ModelRef;
import io.github.kongweiguang.ja.ai.domain.spi.ModelProvider;
import io.github.kongweiguang.ja.ai.domain.stream.AssistantMessageEvent;
import io.github.kongweiguang.ja.ai.domain.stream.CancellationToken;
import io.github.kongweiguang.ja.ai.domain.stream.EventStream;
import io.github.kongweiguang.ja.ai.infrastructure.provider.MockModelProvider;
import io.github.kongweiguang.ja.demo.infrastructure.DemoSimulatedProvider;
import java.util.List;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Test;

/**
 * Authoritative {@code eligibleParentRunId} recovery tests using {@link
 * SessionStore#listRuns(SessionKey)} as the durable chronological source of truth.
 *
 * @author kongweiguang
 */
class EligibleParentRunIdTest {

    /**
     * Cold restart: a fresh DemoRuntimeManager / RunRegistry over the same SessionStore after an
     * ordinary text-only completed chat must STILL populate eligibleParentRunId with the completed
     * runId (previously broken because MessageCodec entries do not contain runId).
     */
    @Test
    void coldRestartRecoversEligibleParentFromDurableStore() throws Exception {
        InMemorySessionStore store = new InMemorySessionStore();
        ModelProvider provider = new TextProvider("hello world");
        String sessionId;
        String runId;

        try (DemoRuntimeManagerTest.Harness harness = DemoRuntimeManagerTest.Harness.create(
                store, provider, List.of())) {
            sessionId = harness.manager().createSession(null).sessionId();
            AgentRun run = harness.manager().startRun(sessionId, "ordinary text chat", "op-1");
            AgentResult result = run.result().toCompletableFuture().get(5, TimeUnit.SECONDS);
            assertThat(result.state()).isEqualTo(RunState.COMPLETED);
            runId = run.runId();

            // Verify eligibleParentRunId is populated while the manager is live.
            var snapshot = harness.manager().sessionRunSnapshot(
                    sessionId, DemoOperatorContext.defaultOperator());
            assertThat(snapshot.eligibleParentRunId()).isEqualTo(runId);
            assertThat(snapshot.hasRuns()).isTrue();
        }

        // Cold restart: fresh manager over the same store.
        try (DemoRuntimeManagerTest.Harness restarted = DemoRuntimeManagerTest.Harness.create(
                store, provider, List.of())) {
            var snapshot = restarted.manager().sessionRunSnapshot(
                    sessionId, DemoOperatorContext.defaultOperator());
            assertThat(snapshot.eligibleParentRunId()).isEqualTo(runId);
            assertThat(snapshot.hasRuns()).isTrue();
        }
    }

    /**
     * LRU reordering: reading an older run via RunRegistry.find() must NOT fool
     * eligibleParentRunId into returning the older accessed run instead of the chronologically
     * newest run.
     */
    @Test
    void lruReorderingDoesNotAffectChronologicalEligibility() throws Exception {
        InMemorySessionStore store = new InMemorySessionStore();
        ModelProvider provider = new TextProvider("response");

        try (DemoRuntimeManagerTest.Harness harness = DemoRuntimeManagerTest.Harness.create(
                store, provider, List.of())) {
            DemoRuntimeManager manager = harness.manager();
            String sessionId = manager.createSession(null).sessionId();

            // Create run R1 (older).
            AgentRun r1 = manager.startRun(sessionId, "first message", "op-r1");
            r1.result().toCompletableFuture().get(5, TimeUnit.SECONDS);

            // Ensure R2 gets a strictly later createdAt timestamp than R1.
            Thread.sleep(5);

            // Create run R2 (newer).
            AgentRun r2 = manager.startRun(sessionId, "second message", "op-r2");
            r2.result().toCompletableFuture().get(5, TimeUnit.SECONDS);

            // Read the OLDER run via requireRun (triggers RunRegistry.find -> LRU reordering).
            manager.requireRun(r1.runId());

            // eligibleParentRunId must STILL return R2 (chronologically newest), not R1.
            var snapshot = manager.sessionRunSnapshot(
                    sessionId, DemoOperatorContext.defaultOperator());
            assertThat(snapshot.eligibleParentRunId()).isEqualTo(r2.runId());
        }
    }

    /**
     * Session with ONLY CANCELLED runs -> eligibleParentRunId is null, but hasRuns is TRUE
     * (the session does have durable runs, even though none are eligible as parents).
     */
    @Test
    void onlyCancelledRunsYieldNullEligibleParent() throws Exception {
        InMemorySessionStore store = new InMemorySessionStore();
        ModelProvider provider = new TextProvider("response");

        try (DemoRuntimeManagerTest.Harness harness = DemoRuntimeManagerTest.Harness.create(
                store, provider, List.of())) {
            DemoRuntimeManager manager = harness.manager();
            String sessionId = manager.createSession(null).sessionId();

            AgentRun run = manager.startRun(sessionId, "will be cancelled", "op-cancel");
            // Abort while running.
            manager.abort(run.runId(), "test cancel");
            run.result().toCompletableFuture().get(5, TimeUnit.SECONDS);

            var snapshot = manager.sessionRunSnapshot(
                    sessionId, DemoOperatorContext.defaultOperator());
            assertThat(snapshot.eligibleParentRunId()).isNull();
            assertThat(snapshot.hasRuns()).isTrue();
        }
    }

    /**
     * Session with completed run R1 followed by cancelled run R2 -> eligibleParentRunId falls
     * back to R1 (the latest eligible run).
     */
    @Test
    void completedThenCancelledFallsBackToCompletedRun() throws Exception {
        InMemorySessionStore store = new InMemorySessionStore();
        ModelProvider provider = new TextProvider("response");

        try (DemoRuntimeManagerTest.Harness harness = DemoRuntimeManagerTest.Harness.create(
                store, provider, List.of())) {
            DemoRuntimeManager manager = harness.manager();
            String sessionId = manager.createSession(null).sessionId();

            // R1: completed.
            AgentRun r1 = manager.startRun(sessionId, "first completed", "op-r1");
            r1.result().toCompletableFuture().get(5, TimeUnit.SECONDS);
            assertThat(r1.state()).isEqualTo(RunState.COMPLETED);

            // Ensure R2 gets a strictly later createdAt timestamp than R1.
            Thread.sleep(5);

            // R2: cancelled.
            AgentRun r2 = manager.startRun(sessionId, "second cancelled", "op-r2");
            manager.abort(r2.runId(), "test cancel");
            r2.result().toCompletableFuture().get(5, TimeUnit.SECONDS);

            var snapshot = manager.sessionRunSnapshot(
                    sessionId, DemoOperatorContext.defaultOperator());
            assertThat(snapshot.eligibleParentRunId()).isEqualTo(r1.runId());
        }
    }

    /** Session with zero runs -> eligibleParentRunId is null and hasRuns is false. */
    @Test
    void zeroRunsYieldNullEligibleParent() throws Exception {
        InMemorySessionStore store = new InMemorySessionStore();
        ModelProvider provider = new TextProvider("response");

        try (DemoRuntimeManagerTest.Harness harness = DemoRuntimeManagerTest.Harness.create(
                store, provider, List.of())) {
            DemoRuntimeManager manager = harness.manager();
            String sessionId = manager.createSession(null).sessionId();

            var snapshot = manager.sessionRunSnapshot(
                    sessionId, DemoOperatorContext.defaultOperator());
            assertThat(snapshot.eligibleParentRunId()).isNull();
            assertThat(snapshot.hasRuns()).isFalse();
        }
    }

    /** Simple provider that always responds with a fixed text, completing immediately. */
    private static final class TextProvider implements ModelProvider {
        private final String response;

        private TextProvider(String response) {
            this.response = response;
        }

        @Override
        public String api() {
            return DemoSimulatedProvider.API;
        }

        @Override
        public EventStream<AssistantMessageEvent, io.github.kongweiguang.ja.ai.domain.model.AssistantMessage>
                stream(CompletionRequest request, CancellationToken cancellation) {
            MockModelProvider mock = new MockModelProvider().enqueueText(response);
            CompletionRequest rewritten = CompletionRequest.Builder.from(request)
                    .model(ModelRef.mock("test-model"))
                    .build();
            return mock.stream(rewritten, cancellation);
        }
    }
}
