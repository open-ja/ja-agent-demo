/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.infrastructure;

import static org.assertj.core.api.Assertions.assertThat;

import io.github.kongweiguang.ja.agent.event.AgentEvent;
import io.github.kongweiguang.ja.agent.run.RunKey;
import io.github.kongweiguang.ja.agent.session.SessionKey;
import io.github.kongweiguang.ja.ai.stream.EventSubscriber;
import io.github.kongweiguang.ja.ai.stream.SequencedEvent;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import java.time.Instant;
import org.junit.jupiter.api.Test;

/**
 * Isolation tests for {@link AuditMiddleware} keyed by full {@link SessionKey}.
 *
 * @author kongweiguang
 */
class AuditMiddlewareTest {
    /**
     * Verifies deleting one session partition only removes notices for that exact
     * {@code (tenantId, userId, sessionId)} and never wipes another user sharing the same session id.
     */
    @Test
    void clearSessionIsolatesUsersAndTenantsSharingSessionId() {
        AuditMiddleware middleware = new AuditMiddleware(new SimpleMeterRegistry());
        SessionKey userA = new SessionKey("tenant-a", "user-a", "shared-session");
        SessionKey userB = new SessionKey("tenant-a", "user-b", "shared-session");
        SessionKey tenantB = new SessionKey("tenant-b", "user-a", "shared-session");
        RunKey runA = RunKey.of(userA, "run-1");
        RunKey runB = RunKey.of(userB, "run-1");
        RunKey runOtherTenant = RunKey.of(tenantB, "run-1");

        emitLoopGuard(middleware, runA, "loop-a");
        emitLoopGuard(middleware, runB, "loop-b");
        emitLoopGuard(middleware, runOtherTenant, "loop-other");

        assertThat(middleware.loopGuardNotices(runA)).hasSize(1);
        assertThat(middleware.loopGuardNotices(runB)).hasSize(1);
        assertThat(middleware.loopGuardNotices(runOtherTenant)).hasSize(1);

        middleware.clearSession(userA);

        assertThat(middleware.loopGuardNotices(runA)).isEmpty();
        assertThat(middleware.loopGuardNotices(runB)).hasSize(1);
        assertThat(middleware.loopGuardNotices(runOtherTenant)).hasSize(1);

        middleware.clearSession(null);
        assertThat(middleware.loopGuardNotices(runB)).hasSize(1);
        assertThat(middleware.loopGuardNotices(runOtherTenant)).hasSize(1);
    }

    private static void emitLoopGuard(AuditMiddleware middleware, RunKey runKey, String reason) {
        EventSubscriber<AgentEvent> subscriber = middleware.observeRun(runKey).orElseThrow();
        subscriber.onEvent(new SequencedEvent<>(
                1L,
                Instant.now(),
                new AgentEvent.LoopGuardTriggered(runKey, 1, reason, "STOP")));
    }
}
