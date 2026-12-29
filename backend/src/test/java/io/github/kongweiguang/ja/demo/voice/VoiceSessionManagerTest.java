/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.voice;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;

import io.github.kongweiguang.ja.agent.session.SessionConflictException;
import io.github.kongweiguang.ja.demo.application.DemoNotFoundException;
import io.github.kongweiguang.ja.demo.application.DemoOperatorContext;
import io.github.kongweiguang.ja.demo.voice.VoiceApiModels.CreateVoiceSessionRequest;
import io.github.kongweiguang.ja.demo.voice.VoiceApiModels.VoiceSessionCreatedResponse;
import io.github.kongweiguang.ja.demo.voice.VoiceApiModels.VoiceSessionStatusResponse;
import io.github.kongweiguang.ja.demo.voice.VoiceRoomGateway.OpenRoomRequest;
import io.github.kongweiguang.ja.demo.voice.VoiceRoomGateway.VoiceRoomHandle;
import io.github.kongweiguang.livekit.agents.AgentState;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Consumer;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpStatus;
import org.springframework.web.server.ResponseStatusException;

/**
 * Offline lifecycle tests for {@link VoiceSessionManager}: creation failure cleanup with zero
 * leaked slots, {@code SessionClosed} reclamation, join-timeout reaping, concurrency caps,
 * operator isolation, interrupt/say ordering, and {@code @PreDestroy} shutdown drain.
 *
 * @author kongweiguang
 */
class VoiceSessionManagerTest {
    private static final Instant NOW = Instant.parse("2026-12-29T14:00:00Z");
    private static final Clock CLOCK = Clock.fixed(NOW, ZoneOffset.UTC);
    private static final DemoOperatorContext ALICE = DemoOperatorContext.authenticated("alice");
    private static final DemoOperatorContext BOB = DemoOperatorContext.authenticated("bob");

    /** Verifies happy path: create -> participant join -> state update -> idempotent delete. */
    @Test
    void happyPathTransitionsToActiveAndIdempotentDeleteReclaimsResources() {
        FakeGateway gateway = new FakeGateway();
        try (VoiceSessionManager manager = newManager(defaultProperties(), gateway)) {
            VoiceSessionCreatedResponse created = manager.createSession(
                    new CreateVoiceSessionRequest("zh", "default", "你好", "avatar-v1"), ALICE);

            assertThat(created.voiceSessionId()).startsWith("vs_");
            assertThat(created.roomName()).startsWith("ja-voice-");
            assertThat(created.state()).isEqualTo("CONNECTING");
            assertThat(created.participantToken()).isNotBlank();
            assertThat(manager.activeSessionCount()).isEqualTo(1);
            assertThat(manager.reservedSlotCount()).isEqualTo(1);

            FakeHandle handle = gateway.handles.getFirst();
            handle.request.onParticipantJoined().run();
            handle.request.onAgentStateChanged().accept(AgentState.LISTENING);

            VoiceSessionStatusResponse status = manager.getSession(created.voiceSessionId(), ALICE);
            assertThat(status.state()).isEqualTo("ACTIVE");
            assertThat(status.agentState()).isEqualTo("listening");

            manager.deleteSession(created.voiceSessionId(), ALICE);
            assertThat(handle.closeCount.get()).isEqualTo(1);
            assertThat(manager.activeSessionCount()).isZero();
            assertThat(manager.reservedSlotCount()).isZero();

            // Repeated delete is strictly idempotent.
            manager.deleteSession(created.voiceSessionId(), ALICE);
            assertThat(manager.activeSessionCount()).isZero();
        }
    }

    /** Ensures creation failures leave zero leaked placeholders or reserved slots. */
    @Test
    void createFailureLeavesZeroLeakedSlotsAndAllowsSubsequentCreate() {
        FakeGateway gateway = new FakeGateway();
        gateway.failNextOpen.set(true);
        VoiceProperties props = defaultProperties();
        props.getPipeline().setMaxConcurrentSessions(1);

        try (VoiceSessionManager manager = newManager(props, gateway)) {
            assertThatThrownBy(() -> manager.createSession(null, ALICE))
                    .isInstanceOf(ResponseStatusException.class);
            assertThat(manager.activeSessionCount()).isZero();
            assertThat(manager.reservedSlotCount()).isZero();

            gateway.failNextOpen.set(false);
            VoiceSessionCreatedResponse created = manager.createSession(null, ALICE);
            assertThat(created.voiceSessionId()).startsWith("vs_");
            assertThat(manager.activeSessionCount()).isEqualTo(1);
            assertThat(manager.reservedSlotCount()).isEqualTo(1);
        }
    }

    /** Automatically removes session and closes handle when SessionClosed completes asynchronously. */
    @Test
    void roomCloseFutureAutomaticallyCleansUpManagedSession() throws Exception {
        FakeGateway gateway = new FakeGateway();
        try (VoiceSessionManager manager = newManager(defaultProperties(), gateway)) {
            VoiceSessionCreatedResponse created = manager.createSession(null, ALICE);
            FakeHandle handle = gateway.handles.getFirst();

            handle.closedFuture.complete(null);

            awaitCondition(() -> manager.activeSessionCount() == 0 && manager.reservedSlotCount() == 0);
            assertThat(handle.closeCount.get()).isGreaterThanOrEqualTo(1);
            assertThatThrownBy(() -> manager.getSession(created.voiceSessionId(), ALICE))
                    .isInstanceOf(DemoNotFoundException.class);
        }
    }

    /** Automatically reaps sessions whose browser participant never joins before joinTimeout. */
    @Test
    void unjoinedSessionIsReapedAfterJoinTimeout() throws Exception {
        VoiceProperties props = defaultProperties();
        props.getPipeline().setJoinTimeout(Duration.ofMillis(120));
        FakeGateway gateway = new FakeGateway();

        try (VoiceSessionManager manager = newManager(props, gateway)) {
            manager.createSession(null, ALICE);
            FakeHandle unjoined = gateway.handles.getFirst();

            awaitCondition(() -> manager.activeSessionCount() == 0 && unjoined.closeCount.get() >= 1);
            assertThat(manager.reservedSlotCount()).isZero();
        }
    }

    /** Enforces maxConcurrentSessions and isolates sessions across different operators. */
    @Test
    void enforcesConcurrencyLimitAndOperatorIsolation() {
        VoiceProperties props = defaultProperties();
        props.getPipeline().setMaxConcurrentSessions(1);
        FakeGateway gateway = new FakeGateway();

        try (VoiceSessionManager manager = newManager(props, gateway)) {
            VoiceSessionCreatedResponse aliceSession = manager.createSession(null, ALICE);

            assertThatThrownBy(() -> manager.createSession(null, BOB))
                    .isInstanceOf(SessionConflictException.class);

            assertThatThrownBy(() -> manager.getSession(aliceSession.voiceSessionId(), BOB))
                    .isInstanceOf(DemoNotFoundException.class);
            assertThatThrownBy(() -> manager.interrupt(aliceSession.voiceSessionId(), BOB))
                    .isInstanceOf(DemoNotFoundException.class);
            assertThatThrownBy(() -> manager.say(aliceSession.voiceSessionId(), "hi", "echo", false, BOB))
                    .isInstanceOf(DemoNotFoundException.class);
            assertThatThrownBy(() -> manager.deleteSession(aliceSession.voiceSessionId(), BOB))
                    .isInstanceOf(DemoNotFoundException.class);
            assertThat(manager.activeSessionCount()).isEqualTo(1);
        }
    }

    /** Awaits interrupt before echo/chat say and maps IllegalStateException to 409 Conflict. */
    @Test
    void sayOrdersInterruptBeforeSpeechAndTranslatesClosedSessionToConflict() {
        FakeGateway gateway = new FakeGateway();
        try (VoiceSessionManager manager = newManager(defaultProperties(), gateway)) {
            VoiceSessionCreatedResponse created = manager.createSession(null, ALICE);
            FakeHandle handle = gateway.handles.getFirst();

            var echoResp = manager.say(created.voiceSessionId(), "测试播报", "echo", true, ALICE);
            assertThat(echoResp.mode()).isEqualTo("echo");
            assertThat(echoResp.accepted()).isTrue();
            assertThat(handle.actions).containsExactly("interrupt", "say:测试播报");

            handle.actions.clear();
            var chatResp = manager.say(created.voiceSessionId(), "今天天气如何", "chat", false, ALICE);
            assertThat(chatResp.mode()).isEqualTo("chat");
            assertThat(handle.actions).containsExactly("generateReply:今天天气如何");

            handle.throwClosedOnAction.set(true);
            assertThatThrownBy(() -> manager.interrupt(created.voiceSessionId(), ALICE))
                    .isInstanceOf(SessionConflictException.class);
            assertThatThrownBy(() -> manager.say(created.voiceSessionId(), "hi", "echo", false, ALICE))
                    .isInstanceOf(SessionConflictException.class);
        }
    }

    /** Drains all active handles and closes the gateway cleanly on @PreDestroy shutdown. */
    @Test
    void shutdownCloseDrainsAllSessionsAndClosesGateway() {
        FakeGateway gateway = new FakeGateway();
        VoiceSessionManager manager = newManager(defaultProperties(), gateway);
        manager.createSession(null, ALICE);
        manager.createSession(null, BOB);
        assertThat(manager.activeSessionCount()).isEqualTo(2);

        manager.close();

        assertThat(manager.activeSessionCount()).isZero();
        assertThat(manager.reservedSlotCount()).isZero();
        assertThat(gateway.gatewayClosed.get()).isTrue();
        assertThat(gateway.handles).allSatisfy(h -> assertThat(h.closeCount.get()).isEqualTo(1));
    }

    /** Captures participant join, agent state, and error callbacks fired synchronously inside openSession. */
    @Test
    void capturesEarlyCallbacksFiredDuringOpenSession() {
        FakeGateway gateway = new FakeGateway();
        gateway.beforeReturnHook = handle -> {
            handle.request.onParticipantJoined().run();
            handle.request.onAgentStateChanged().accept(AgentState.SPEAKING);
            handle.request.onError().accept("transient-warning");
        };

        try (VoiceSessionManager manager = newManager(defaultProperties(), gateway)) {
            VoiceSessionCreatedResponse created = manager.createSession(null, ALICE);
            assertThat(created.state()).isEqualTo("ACTIVE");

            VoiceSessionStatusResponse status = manager.getSession(created.voiceSessionId(), ALICE);
            assertThat(status.state()).isEqualTo("ACTIVE");
            assertThat(status.agentState()).isEqualTo("speaking");
            assertThat(status.errorMessage()).isEqualTo("transient-warning");
        }
    }

    /** Rejects a room handle that already died during startup with 502 instead of returning 201. */
    @Test
    void deadOnArrivalHandleThrowsBadGatewayAndReleasesSlot() {
        FakeGateway gateway = new FakeGateway();
        gateway.beforeReturnHook = handle -> handle.closedFuture.complete(null);

        try (VoiceSessionManager manager = newManager(defaultProperties(), gateway)) {
            assertThatThrownBy(() -> manager.createSession(null, ALICE))
                    .isInstanceOf(ResponseStatusException.class)
                    .satisfies(ex -> {
                        ResponseStatusException rse = (ResponseStatusException) ex;
                        assertThat(rse.getStatusCode()).isEqualTo(HttpStatus.BAD_GATEWAY);
                        assertThat(rse.getReason()).isEqualTo("Failed to initialize LiveKit voice session");
                    });
            assertThat(manager.activeSessionCount()).isZero();
            assertThat(manager.reservedSlotCount()).isZero();
            assertThat(gateway.handles.getFirst().closeCount.get()).isEqualTo(1);
        }
    }

    /** Eliminates TOCTOU race between join-timeout reaper and concurrent participant join. */
    @Test
    void concurrentJoinAndReaperNeverLeaveInconsistentStateOrLeakedSlots() throws Exception {
        for (int round = 0; round < 30; round++) {
            VoiceProperties props = defaultProperties();
            props.getPipeline().setJoinTimeout(Duration.ofMillis(15));
            FakeGateway gateway = new FakeGateway();

            try (VoiceSessionManager manager = newManager(props, gateway)) {
                VoiceSessionCreatedResponse created = manager.createSession(null, ALICE);
                FakeHandle handle = gateway.handles.getFirst();

                // Sleep near the join timeout edge so join and reaper contend concurrently.
                Thread.sleep(12L);
                handle.request.onParticipantJoined().run();
                Thread.sleep(40L);

                if (manager.activeSessionCount() == 1) {
                    assertThat(manager.reservedSlotCount()).isEqualTo(1);
                    assertThat(handle.closeCount.get()).isZero();
                    assertThat(manager.getSession(created.voiceSessionId(), ALICE).state())
                            .isEqualTo("ACTIVE");
                } else {
                    assertThat(manager.activeSessionCount()).isZero();
                    assertThat(manager.reservedSlotCount()).isZero();
                    assertThat(handle.closeCount.get()).isEqualTo(1);
                }
            }
        }
    }

    /** Translates interrupt timeout to 504 Gateway Timeout instead of leaking HTTP 500. */
    @Test
    void interruptTimeoutMapsToGatewayTimeout() {
        FakeGateway gateway = new FakeGateway();
        VoiceHealthProbe stubProbe = new VoiceHealthProbe() {
            @Override
            public ProbeResult probe(VoiceProperties properties) {
                return new ProbeResult(true, true, true, true, true, List.of());
            }
        };
        try (VoiceSessionManager manager = new VoiceSessionManager(
                defaultProperties(),
                new VoiceTokenSigner(CLOCK),
                stubProbe,
                gateway,
                mock(JaVoiceLlmBridge.VoiceRunBackend.class),
                CLOCK,
                Duration.ofMillis(60))) {
            VoiceSessionCreatedResponse created = manager.createSession(null, ALICE);
            FakeHandle handle = gateway.handles.getFirst();
            handle.hangOnInterrupt.set(true);

            assertThatThrownBy(() -> manager.interrupt(created.voiceSessionId(), ALICE))
                    .isInstanceOf(ResponseStatusException.class)
                    .satisfies(ex -> {
                        ResponseStatusException rse = (ResponseStatusException) ex;
                        assertThat(rse.getStatusCode()).isEqualTo(HttpStatus.GATEWAY_TIMEOUT);
                        assertThat(rse.getReason()).isEqualTo("Voice interrupt timed out");
                    });

            assertThatThrownBy(() -> manager.say(created.voiceSessionId(), "hello", "echo", true, ALICE))
                    .isInstanceOf(ResponseStatusException.class)
                    .satisfies(ex -> assertThat(((ResponseStatusException) ex).getStatusCode())
                            .isEqualTo(HttpStatus.GATEWAY_TIMEOUT));
        }
    }

    /** Ensures 502 error reasons never leak raw internal URLs, file paths, or exception details. */
    @Test
    void createFailureReturnsGenericBadGatewayWithoutLeakingInternalDetails() {
        FakeGateway gateway = new FakeGateway();
        gateway.customOpenError.set(new IllegalStateException(
                "Connection refused to ws://internal-livekit.corp:7880 while loading /opt/onnx/smart-turn.onnx"));

        try (VoiceSessionManager manager = newManager(defaultProperties(), gateway)) {
            assertThatThrownBy(() -> manager.createSession(null, ALICE))
                    .isInstanceOf(ResponseStatusException.class)
                    .satisfies(ex -> {
                        ResponseStatusException rse = (ResponseStatusException) ex;
                        assertThat(rse.getStatusCode()).isEqualTo(HttpStatus.BAD_GATEWAY);
                        assertThat(rse.getReason()).isEqualTo("Failed to initialize LiveKit voice session");
                        assertThat(rse.getMessage())
                                .doesNotContain("internal-livekit.corp")
                                .doesNotContain("smart-turn.onnx");
                    });
            assertThat(manager.activeSessionCount()).isZero();
            assertThat(manager.reservedSlotCount()).isZero();
        }
    }

    /** Ensures shutdown waits for in-flight createSession and tears down the newly opened handle. */
    @Test
    void shutdownDuringInFlightCreateSessionWaitsAndCleansUpNewHandle() throws Exception {
        CountDownLatch enteredOpen = new CountDownLatch(1);
        CountDownLatch releaseOpen = new CountDownLatch(1);
        AtomicBoolean gatewayClosedBeforeOpenFinished = new AtomicBoolean();
        FakeGateway gateway = new FakeGateway();
        gateway.beforeReturnHook = handle -> {
            enteredOpen.countDown();
            try {
                releaseOpen.await(2, TimeUnit.SECONDS);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
            if (gateway.gatewayClosed.get()) {
                gatewayClosedBeforeOpenFinished.set(true);
            }
        };

        VoiceSessionManager manager = newManager(defaultProperties(), gateway);
        CompletableFuture<Throwable> createResult = CompletableFuture.supplyAsync(() -> {
            try {
                manager.createSession(null, ALICE);
                return null;
            } catch (Throwable error) {
                return error;
            }
        });

        assertThat(enteredOpen.await(2, TimeUnit.SECONDS)).isTrue();
        CompletableFuture<Void> closeFuture = CompletableFuture.runAsync(manager::close);
        Thread.sleep(60L);
        assertThat(gateway.gatewayClosed.get()).isFalse();

        releaseOpen.countDown();
        Throwable thrown = createResult.get(2, TimeUnit.SECONDS);
        closeFuture.get(2, TimeUnit.SECONDS);

        assertThat(thrown).isInstanceOf(ResponseStatusException.class);
        assertThat(((ResponseStatusException) thrown).getStatusCode())
                .isEqualTo(HttpStatus.SERVICE_UNAVAILABLE);
        assertThat(gatewayClosedBeforeOpenFinished.get()).isFalse();
        assertThat(gateway.gatewayClosed.get()).isTrue();
        assertThat(manager.activeSessionCount()).isZero();
        assertThat(manager.reservedSlotCount()).isZero();
        assertThat(gateway.handles.getFirst().closeCount.get()).isEqualTo(1);
    }

    /** Verifies startup property validation accepts defaults and rejects invalid bounds/blank URLs. */
    @Test
    void voicePropertiesValidationChecksBoundsAndRequiredFields() {
        VoiceProperties valid = defaultProperties();
        valid.validate();

        VoiceProperties badSlots = defaultProperties();
        badSlots.getPipeline().setMaxConcurrentSessions(0);
        assertThatThrownBy(badSlots::validate).isInstanceOf(IllegalArgumentException.class);

        VoiceProperties badTtl = defaultProperties();
        badTtl.getLivekit().setTokenTtl(Duration.ZERO);
        assertThatThrownBy(badTtl::validate).isInstanceOf(IllegalArgumentException.class);

        VoiceProperties blankSecretWhenEnabled = defaultProperties();
        blankSecretWhenEnabled.getLivekit().setApiSecret("  ");
        assertThatThrownBy(blankSecretWhenEnabled::validate).isInstanceOf(IllegalArgumentException.class);

        VoiceProperties blankSecretWhenDisabled = defaultProperties();
        blankSecretWhenDisabled.setEnabled(false);
        blankSecretWhenDisabled.getLivekit().setApiSecret("");
        blankSecretWhenDisabled.validate();
    }

    private static VoiceSessionManager newManager(VoiceProperties props, FakeGateway gateway) {
        VoiceHealthProbe stubProbe = new VoiceHealthProbe() {
            @Override
            public ProbeResult probe(VoiceProperties properties) {
                return new ProbeResult(true, true, true, true, true, List.of());
            }
        };
        return new VoiceSessionManager(
                props,
                new VoiceTokenSigner(CLOCK),
                stubProbe,
                gateway,
                mock(JaVoiceLlmBridge.VoiceRunBackend.class),
                CLOCK);
    }

    private static VoiceProperties defaultProperties() {
        VoiceProperties props = new VoiceProperties();
        props.setEnabled(true);
        props.getPipeline().setJoinTimeout(Duration.ofSeconds(30));
        props.getPipeline().setMaxConcurrentSessions(4);
        return props;
    }

    private static void awaitCondition(java.util.function.BooleanSupplier condition) throws Exception {
        long deadline = System.nanoTime() + Duration.ofSeconds(3).toNanos();
        while (!condition.getAsBoolean() && System.nanoTime() < deadline) {
            Thread.sleep(15L);
        }
        assertThat(condition.getAsBoolean()).isTrue();
    }

    private static final class FakeGateway implements VoiceRoomGateway {
        final List<FakeHandle> handles = new CopyOnWriteArrayList<>();
        final AtomicBoolean failNextOpen = new AtomicBoolean();
        final AtomicReference<RuntimeException> customOpenError = new AtomicReference<>();
        final AtomicBoolean gatewayClosed = new AtomicBoolean();
        volatile Consumer<FakeHandle> beforeReturnHook;

        @Override
        public VoiceRoomHandle openSession(OpenRoomRequest request) {
            RuntimeException custom = customOpenError.get();
            if (custom != null) {
                throw custom;
            }
            if (failNextOpen.get()) {
                throw new IllegalStateException("Simulated LiveKit connect failure");
            }
            FakeHandle handle = new FakeHandle(request);
            handles.add(handle);
            Consumer<FakeHandle> hook = beforeReturnHook;
            if (hook != null) {
                hook.accept(handle);
            }
            return handle;
        }

        @Override
        public String effectiveEotMode() {
            return "smart-turn-v3";
        }

        @Override
        public void close() {
            gatewayClosed.set(true);
        }
    }

    private static final class FakeHandle implements VoiceRoomHandle {
        final OpenRoomRequest request;
        final CompletableFuture<Void> closedFuture = new CompletableFuture<>();
        final AtomicInteger closeCount = new AtomicInteger();
        final AtomicBoolean throwClosedOnAction = new AtomicBoolean();
        final AtomicBoolean hangOnInterrupt = new AtomicBoolean();
        final List<String> actions = new CopyOnWriteArrayList<>();

        private FakeHandle(OpenRoomRequest request) {
            this.request = request;
        }

        @Override
        public AgentState agentState() {
            return AgentState.LISTENING;
        }

        @Override
        public CompletableFuture<Void> closed() {
            return closedFuture;
        }

        @Override
        public CompletableFuture<Void> interrupt() {
            if (throwClosedOnAction.get()) {
                throw new IllegalStateException("Session is closed");
            }
            actions.add("interrupt");
            if (hangOnInterrupt.get()) {
                return new CompletableFuture<>();
            }
            return CompletableFuture.completedFuture(null);
        }

        @Override
        public void say(String text) {
            if (throwClosedOnAction.get()) {
                throw new IllegalStateException("Session is closed");
            }
            actions.add("say:" + text);
        }

        @Override
        public void generateReply(String text) {
            if (throwClosedOnAction.get()) {
                throw new IllegalStateException("Session is closed");
            }
            actions.add("generateReply:" + text);
        }

        @Override
        public void close() {
            closeCount.incrementAndGet();
            closedFuture.complete(null);
        }
    }
}
