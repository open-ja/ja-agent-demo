/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.application;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import io.github.kongweiguang.ja.agent.domain.event.AgentEvent;
import io.github.kongweiguang.ja.agent.domain.run.AgentResult;
import io.github.kongweiguang.ja.agent.domain.run.AgentRun;
import io.github.kongweiguang.ja.agent.domain.run.RunState;
import io.github.kongweiguang.ja.agent.domain.session.SessionBusyException;
import io.github.kongweiguang.ja.ai.domain.stream.EventStream;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.function.BiConsumer;
import org.junit.jupiter.api.Test;

/**
 * Verifies execution/suspension partitioning, shutdown semantics, and bounded terminal replay.
 *
 * @author kongweiguang
 */
class RunRegistryTest {

    /** Separates executing, waiting, and terminal runs and aborts only executing runs on shutdown. */
    @Test
    void classifiesStatesAndShutdownAbortsOnlyExecutingRuns() {
        RunRegistry registry = new RunRegistry();
        FakeRun executing = new FakeRun("run-exec", "session-1", RunState.RUNNING);
        FakeRun suspended = new FakeRun("run-wait", "session-2", RunState.WAITING_APPROVAL);
        registry.register(executing);
        registry.register(suspended);

        assertThat(registry.activeCount()).isEqualTo(1);
        assertThat(registry.waitingCount()).isEqualTo(1);
        assertThat(registry.activeRunId("session-1")).isEqualTo("run-exec");
        assertThat(registry.activeRunId("session-2")).isNull();
        assertThat(registry.suspendedRunId("session-2")).isEqualTo("run-wait");
        assertThat(registry.suspendedRunId("session-1")).isNull();
        assertThat(registry.find("run-exec")).containsSame(executing);
        assertThat(registry.find("run-wait")).containsSame(suspended);
        assertThat(registry.find("missing")).isEmpty();
        assertThat(registry.isSuspended("run-wait")).isTrue();
        assertThat(registry.isSuspended("run-exec")).isFalse();
        assertThatThrownBy(() -> registry.requireActive("run-wait"))
                .isInstanceOf(SessionBusyException.class);
        assertThatThrownBy(registry::ensureNoActiveOrSuspendedRuns)
                .isInstanceOf(SessionBusyException.class);

        registry.abortAll("shutdown");

        assertThat(executing.abortReasons).containsExactly("shutdown");
        assertThat(suspended.abortReasons).isEmpty();

        suspended.transition(RunState.RUNNING);
        assertThat(registry.activeCount()).isEqualTo(2);
        assertThat(registry.waitingCount()).isZero();
        assertThat(registry.activeRunId("session-2")).isEqualTo("run-wait");
        assertThat(registry.requireActive("run-wait")).isSameAs(suspended);

        executing.complete();
        assertThat(registry.activeCount()).isEqualTo(1);
        assertThat(registry.find("run-exec")).containsSame(executing);
        assertThat(registry.find("run-exec").orElseThrow().state()).isEqualTo(RunState.COMPLETED);

        suspended.complete();
        assertThat(registry.activeCount()).isZero();
        assertThat(registry.waitingCount()).isZero();
        registry.ensureNoActiveOrSuspendedRuns();

        registry.removeSession("session-1");
        assertThat(registry.find("run-exec")).isEmpty();
        assertThat(registry.find("run-wait")).isPresent();
    }

    /** Keeps only the newest 100 terminal handles in access-ordered recent storage. */
    @Test
    void boundsTerminalReplayCacheToNewestHundredEntries() {
        RunRegistry registry = new RunRegistry();
        List<FakeRun> runs = new ArrayList<>();
        for (int index = 0; index < 105; index++) {
            FakeRun run = new FakeRun("run-" + index, "session-" + index, RunState.RUNNING);
            runs.add(run);
            registry.register(run);
            run.complete();
        }

        assertThat(registry.find("run-0")).isEmpty();
        assertThat(registry.find("run-4")).isEmpty();
        assertThat(registry.find("run-5")).isPresent();
        assertThat(registry.find("run-104")).isPresent();

        assertThat(registry.find("run-5")).isPresent();
        FakeRun newest = new FakeRun("run-105", "session-105", RunState.RUNNING);
        registry.register(newest);
        newest.complete();

        assertThat(registry.find("run-6")).isEmpty();
        assertThat(registry.find("run-5")).isPresent();
        assertThat(registry.find("run-105")).isPresent();

        registry.clear();
        assertThat(registry.find("run-105")).isEmpty();
    }

    /** Verifies repeated projection registers one callback and stale handles cannot overwrite new ones. */
    @Test
    void registrationIsIdempotentByRunAndHandleIdentity() {
        RunRegistry registry = new RunRegistry();
        FakeRun run = new FakeRun("run-1", "session-1", RunState.RUNNING);

        registry.register(run);
        registry.register(run);
        registry.register(run);

        assertThat(run.result.callbackCount).isEqualTo(1);
        FakeRun restored = new FakeRun("run-1", "session-1", RunState.RUNNING);
        registry.register(restored);
        assertThat(restored.result.callbackCount).isEqualTo(1);
        run.complete();
        assertThat(registry.find("run-1")).containsSame(restored);
        restored.complete();
        assertThat(registry.find("run-1")).containsSame(restored);
    }

    /** Minimal mutable run double exposing only the identity, state, result, and abort surface. */
    private static final class FakeRun implements AgentRun {
        private final String runId;
        private final String sessionId;
        private final TrackingFuture result = new TrackingFuture();
        private final List<String> abortReasons = new ArrayList<>();
        private volatile RunState state;

        /** Creates a run double in the requested initial state. */
        private FakeRun(String runId, String sessionId, RunState state) {
            this.runId = runId;
            this.sessionId = sessionId;
            this.state = state;
        }

        /** Returns the stable run identity. */
        @Override
        public String runId() {
            return runId;
        }

        /** Returns the owning session identity. */
        @Override
        public String sessionId() {
            return sessionId;
        }

        /** Returns the current explicit state. */
        @Override
        public RunState state() {
            return state;
        }

        /** Returns an unused stream; the registry never inspects events. */
        @Override
        public EventStream<AgentEvent, AgentResult> events() {
            throw new UnsupportedOperationException("events are not used by RunRegistry tests");
        }

        /** Returns the controllable terminal result future. */
        @Override
        public CompletableFuture<AgentResult> result() {
            return result;
        }

        /** Counts callback installation attempts while retaining real CompletableFuture semantics. */
        private static final class TrackingFuture extends CompletableFuture<AgentResult> {
            private int callbackCount;

            @Override
            public CompletableFuture<AgentResult> whenComplete(
                    BiConsumer<? super AgentResult, ? super Throwable> action) {
                callbackCount++;
                return super.whenComplete(action);
            }
        }

        /** Records a cooperative abort request without changing the synthetic lifecycle. */
        @Override
        public void abort(String reason) {
            abortReasons.add(reason);
        }

        /** Changes the observed state for transition tests. */
        private void transition(RunState next) {
            state = next;
        }

        /** Marks the run terminal and completes its result future. */
        private void complete() {
            state = RunState.COMPLETED;
            result.complete(null);
        }
    }
}
