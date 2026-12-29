/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.voice;

import io.github.kongweiguang.ja.agent.session.SessionConflictException;
import io.github.kongweiguang.ja.agent.session.SessionKey;
import io.github.kongweiguang.ja.demo.application.DemoNotFoundException;
import io.github.kongweiguang.ja.demo.application.DemoOperatorContext;
import io.github.kongweiguang.ja.demo.application.DemoRuntimeManager;
import io.github.kongweiguang.ja.demo.voice.VoiceApiModels.CreateVoiceSessionRequest;
import io.github.kongweiguang.ja.demo.voice.VoiceApiModels.LiveKitStatusView;
import io.github.kongweiguang.ja.demo.voice.VoiceApiModels.PipelineStatusView;
import io.github.kongweiguang.ja.demo.voice.VoiceApiModels.SpeechStatusView;
import io.github.kongweiguang.ja.demo.voice.VoiceApiModels.VoiceInterruptResponse;
import io.github.kongweiguang.ja.demo.voice.VoiceApiModels.VoiceSayResponse;
import io.github.kongweiguang.ja.demo.voice.VoiceApiModels.VoiceSessionCreatedResponse;
import io.github.kongweiguang.ja.demo.voice.VoiceApiModels.VoiceSessionStatusResponse;
import io.github.kongweiguang.ja.demo.voice.VoiceApiModels.VoiceStatusIssue;
import io.github.kongweiguang.ja.demo.voice.VoiceApiModels.VoiceStatusResponse;
import io.github.kongweiguang.ja.demo.voice.VoiceRoomGateway.OpenRoomRequest;
import io.github.kongweiguang.ja.demo.voice.VoiceRoomGateway.VoiceRoomHandle;
import io.github.kongweiguang.livekit.agents.AgentState;
import jakarta.annotation.PreDestroy;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Objects;
import java.util.UUID;
import java.util.concurrent.CompletionException;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.http.HttpStatus;
import org.springframework.web.server.ResponseStatusException;

/**
 * Authoritative lifecycle coordinator for LiveKit digital-human voice sessions.
 *
 * <p>Enforces four-way resource reclamation so neither LiveKit {@code Room} handles nor in-flight
 * Ja runs can ever leak:
 * <ol>
 *   <li>Explicit idempotent {@link #deleteSession(String, DemoOperatorContext)};
 *   <li>Automatic cleanup when {@link VoiceRoomHandle#closed()} completes (triggered by
 *       {@code closeOnDisconnect} or fatal pipeline error);
 *   <li>Scheduled join-timeout reaper if the browser participant never joins the room;
 *   <li>Bounded {@link #close()} / {@link PreDestroy} drain releasing all active sessions and
 *       shared ONNX / HTTP resources.
 * </ol>
 *
 * <p>Slot admission uses an atomic reservation counter released on any creation failure so failed
 * startups never leave dirty placeholders in {@code activeSessions}.
 *
 * @author kongweiguang
 */
public final class VoiceSessionManager implements AutoCloseable {
    private static final Logger LOGGER = LoggerFactory.getLogger(VoiceSessionManager.class);
    private static final Duration INTERRUPT_TIMEOUT = Duration.ofSeconds(3);
    private static final Duration SHUTDOWN_INFLIGHT_WAIT = Duration.ofSeconds(2);
    private static final String VOICE_PARTITION_SUFFIX = ":voice";

    private final VoiceProperties properties;
    private final VoiceTokenSigner tokenSigner;
    private final VoiceHealthProbe healthProbe;
    private final VoiceRoomGateway roomGateway;
    private final JaVoiceLlmBridge.VoiceRunBackend runBackend;
    private final Clock clock;
    private final Duration interruptTimeout;

    private final ConcurrentHashMap<String, ManagedVoiceSession> activeSessions =
            new ConcurrentHashMap<>();
    private final AtomicInteger reservedSlots = new AtomicInteger();
    private final AtomicInteger inFlightCreations = new AtomicInteger();
    private final Object inFlightMonitor = new Object();
    private final AtomicBoolean closed = new AtomicBoolean();
    private final ScheduledExecutorService reaperScheduler =
            Executors.newSingleThreadScheduledExecutor(runnable -> {
                Thread thread = new Thread(runnable, "ja-voice-reaper");
                thread.setDaemon(true);
                return thread;
            });
    private final ExecutorService cleanupExecutor = Executors.newVirtualThreadPerTaskExecutor();

    /** Creates the production manager wired to the shared {@link DemoRuntimeManager}. */
    public VoiceSessionManager(
            VoiceProperties properties,
            VoiceTokenSigner tokenSigner,
            VoiceHealthProbe healthProbe,
            VoiceRoomGateway roomGateway,
            DemoRuntimeManager runtimeManager) {
        this(
                properties,
                tokenSigner,
                healthProbe,
                roomGateway,
                JaVoiceLlmBridge.VoiceRunBackend.fromRuntimeManager(runtimeManager),
                Clock.systemUTC(),
                INTERRUPT_TIMEOUT);
    }

    /** Creates a manager with injectable run backend and clock for deterministic unit tests. */
    public VoiceSessionManager(
            VoiceProperties properties,
            VoiceTokenSigner tokenSigner,
            VoiceHealthProbe healthProbe,
            VoiceRoomGateway roomGateway,
            JaVoiceLlmBridge.VoiceRunBackend runBackend,
            Clock clock) {
        this(properties, tokenSigner, healthProbe, roomGateway, runBackend, clock, INTERRUPT_TIMEOUT);
    }

    /** Package-private constructor supporting bounded fast interrupt timeout testing. */
    VoiceSessionManager(
            VoiceProperties properties,
            VoiceTokenSigner tokenSigner,
            VoiceHealthProbe healthProbe,
            VoiceRoomGateway roomGateway,
            JaVoiceLlmBridge.VoiceRunBackend runBackend,
            Clock clock,
            Duration interruptTimeout) {
        this.properties = Objects.requireNonNull(properties, "properties");
        this.tokenSigner = Objects.requireNonNull(tokenSigner, "tokenSigner");
        this.healthProbe = Objects.requireNonNull(healthProbe, "healthProbe");
        this.roomGateway = Objects.requireNonNull(roomGateway, "roomGateway");
        this.runBackend = Objects.requireNonNull(runBackend, "runBackend");
        this.clock = Objects.requireNonNull(clock, "clock");
        this.interruptTimeout = Objects.requireNonNull(interruptTimeout, "interruptTimeout");
    }

    /** Returns redacted voice readiness and pipeline diagnostics for {@code GET /api/v1/voice/status}. */
    public VoiceStatusResponse status() {
        VoiceHealthProbe.ProbeResult probe = healthProbe.probe(properties);
        int active = activeSessions.size();
        int max = Math.max(1, properties.getPipeline().getMaxConcurrentSessions());
        List<VoiceStatusIssue> issues = new ArrayList<>(probe.issues());
        if (properties.isEnabled() && active >= max) {
            issues.add(new VoiceStatusIssue(
                    "VOICE_CAPACITY_FULL",
                    "warning",
                    "当前同时在线的语音会话数量已达上限（" + active + "/" + max + "）",
                    "请先结束已有语音会话，或调高 ja.demo.voice.pipeline.max-concurrent-sessions。"));
        }
        boolean ready = properties.isEnabled()
                && probe.livekitConfigured()
                && probe.livekitReachable()
                && probe.speechSttConfigured()
                && probe.speechTtsConfigured()
                && probe.speechReachable()
                && active < max;
        return new VoiceStatusResponse(
                properties.isEnabled(),
                ready,
                new LiveKitStatusView(
                        probe.livekitConfigured(),
                        probe.livekitReachable(),
                        properties.resolvedPublicLiveKitUrl()),
                new SpeechStatusView(
                        probe.speechSttConfigured(),
                        probe.speechTtsConfigured(),
                        probe.speechReachable(),
                        properties.getSpeech().getSttModel(),
                        properties.getSpeech().getTtsModel(),
                        properties.getSpeech().getTtsVoice()),
                new PipelineStatusView(
                        "silero-v5",
                        roomGateway.effectiveEotMode(),
                        DemoRuntimeManager.VOICE_ASSISTANT_PROFILE_ID),
                active,
                max,
                List.copyOf(issues));
    }

    /**
     * Admits a new voice session: tracks in-flight startup against concurrent shutdown, pre-allocates
     * {@link ManagedVoiceSession} so early LiveKit callbacks fired during {@code openSession()} are
     * never lost, verifies the room did not die on arrival, and signs a minimal-privilege user token.
     */
    public VoiceSessionCreatedResponse createSession(
            CreateVoiceSessionRequest request, DemoOperatorContext operator) {
        Objects.requireNonNull(operator, "operator");
        inFlightCreations.incrementAndGet();
        try {
            ensureOpen();
            if (!properties.isEnabled()) {
                throw new ResponseStatusException(
                        HttpStatus.SERVICE_UNAVAILABLE, "Digital human voice mode is disabled");
            }
            if (!properties.getLivekit().isConfigured()) {
                throw new ResponseStatusException(
                        HttpStatus.SERVICE_UNAVAILABLE, "LiveKit voice configuration is incomplete");
            }
            if (!properties.getSpeech().isSttConfigured()
                    || !properties.getSpeech().isTtsConfigured()) {
                throw new ResponseStatusException(
                        HttpStatus.SERVICE_UNAVAILABLE, "Speech STT/TTS configuration is incomplete");
            }

            int maxSessions = Math.max(1, properties.getPipeline().getMaxConcurrentSessions());
            if (!tryReserveSlot(maxSessions)) {
                throw new SessionConflictException(
                        "voice",
                        "Maximum concurrent voice sessions reached (" + maxSessions + ")");
            }

            String shortId = UUID.randomUUID().toString().replace("-", "").substring(0, 12);
            String voiceSessionId = "vs_" + shortId;
            String roomPrefix = sanitizePrefix(properties.getLivekit().getRoomPrefix());
            String roomName = roomPrefix + "-" + shortId;
            String participantIdentity = "ja-user-" + shortId;
            String agentIdentity = sanitizeIdentity(properties.getLivekit().getAgentIdentity());
            Duration tokenTtl = properties.getLivekit().getTokenTtl();

            String language = request != null
                    && request.language() != null
                    && !request.language().isBlank()
                    ? request.language().strip()
                    : properties.getSpeech().getLanguage();
            String voice = request != null && request.voice() != null && !request.voice().isBlank()
                    ? request.voice().strip()
                    : properties.getSpeech().getTtsVoice();
            String greeting = request != null && request.greeting() != null
                    ? request.greeting().strip()
                    : properties.getPipeline().getGreeting();
            String avatarId = request != null
                    && request.avatarId() != null
                    && !request.avatarId().isBlank()
                    ? request.avatarId().strip()
                    : null;

            SessionKey voiceSessionKey = voiceSessionKey(operator, voiceSessionId);
            ManagedVoiceSession managed = new ManagedVoiceSession(
                    voiceSessionId, roomName, operator, clock.instant());

            try {
                VoiceTokenSigner.SignedToken agentToken = tokenSigner.signAgentToken(
                        properties.getLivekit().getApiKey(),
                        properties.getLivekit().getApiSecret(),
                        roomName,
                        agentIdentity,
                        tokenTtl);
                VoiceTokenSigner.SignedToken participantToken = tokenSigner.signParticipantToken(
                        properties.getLivekit().getApiKey(),
                        properties.getLivekit().getApiSecret(),
                        roomName,
                        participantIdentity,
                        operator.identity(),
                        tokenTtl);

                OpenRoomRequest openRequest = new OpenRoomRequest(
                        voiceSessionId,
                        properties.getLivekit().getUrl().strip(),
                        roomName,
                        agentToken.token(),
                        participantIdentity,
                        language,
                        voice,
                        greeting,
                        avatarId,
                        eventPublisher -> {
                            JaVoiceLlmBridge bridge = new JaVoiceLlmBridge(
                                    runBackend,
                                    voiceSessionKey,
                                    operator.identity(),
                                    eventPublisher,
                                    Duration.ofSeconds(4));
                            managed.attachBridge(bridge);
                            return bridge;
                        },
                        () -> managed.markParticipantJoined(clock.instant()),
                        agentState -> managed.onAgentStateChanged(agentState, clock.instant()),
                        errorMessage -> managed.recordError(errorMessage, clock.instant()));

                VoiceRoomHandle handle = roomGateway.openSession(openRequest);
                managed.attachHandle(handle);
                managed.syncInitialAgentState(handle.agentState());

                if (handle.closed().isDone()) {
                    LOGGER.warn(
                            "LiveKit voice room {} for session {} closed before startup completed",
                            roomName,
                            voiceSessionId);
                    cleanupManagedSession(managed, "dead-on-arrival");
                    throw new ResponseStatusException(
                            HttpStatus.BAD_GATEWAY,
                            "Failed to initialize LiveKit voice session");
                }

                managed.markOpenComplete();
                activeSessions.put(voiceSessionId, managed);

                if (closed.get()) {
                    cleanupManagedSession(managed, "manager-closed");
                    throw new ResponseStatusException(
                            HttpStatus.SERVICE_UNAVAILABLE,
                            "Voice session manager is shutting down");
                }

                Duration joinTimeout = properties.getPipeline().getJoinTimeout();
                if (!managed.hasParticipantJoined()
                        && joinTimeout != null
                        && !joinTimeout.isNegative()
                        && !joinTimeout.isZero()) {
                    ScheduledFuture<?> timeoutTask = reaperScheduler.schedule(
                            () -> reapIfUnjoined(voiceSessionId, managed),
                            joinTimeout.toMillis(),
                            TimeUnit.MILLISECONDS);
                    managed.setJoinTimeoutTask(timeoutTask);
                }

                handle.closed().whenCompleteAsync(
                        (ignored, err) -> cleanupManagedSession(managed, "room-closed"),
                        cleanupExecutor);

                return new VoiceSessionCreatedResponse(
                        voiceSessionId,
                        roomName,
                        properties.resolvedPublicLiveKitUrl(),
                        participantToken.token(),
                        participantIdentity,
                        agentIdentity,
                        DemoRuntimeManager.VOICE_ASSISTANT_PROFILE_ID,
                        managed.state(),
                        participantToken.expiresAt());
            } catch (Throwable failure) {
                cleanupManagedSession(managed, "create-failed");
                if (failure instanceof ResponseStatusException rse) {
                    throw rse;
                }
                if (failure instanceof SessionConflictException sce) {
                    throw sce;
                }
                if (closed.get()) {
                    throw new ResponseStatusException(
                            HttpStatus.SERVICE_UNAVAILABLE,
                            "Voice session manager is shutting down");
                }
                LOGGER.warn(
                        "Failed to initialize LiveKit voice session {} in room {}: {}",
                        voiceSessionId,
                        roomName,
                        failure.getMessage(),
                        failure);
                throw new ResponseStatusException(
                        HttpStatus.BAD_GATEWAY,
                        "Failed to initialize LiveKit voice session");
            }
        } finally {
            if (inFlightCreations.decrementAndGet() == 0) {
                synchronized (inFlightMonitor) {
                    inFlightMonitor.notifyAll();
                }
            }
        }
    }

    /** Returns authoritative status for an owned active voice session, or throws 404. */
    public VoiceSessionStatusResponse getSession(
            String voiceSessionId, DemoOperatorContext operator) {
        ManagedVoiceSession session = requireOwnedSession(voiceSessionId, operator);
        return session.toStatusResponse();
    }

    /**
     * Interrupts current speech/thinking and aborts the active Ja run if present.
     *
     * <p>Maps closed-session races to HTTP 409 and bounded interrupt timeouts to HTTP 504 so
     * callers receive truthful, actionable status codes rather than generic HTTP 500s.
     */
    public VoiceInterruptResponse interrupt(String voiceSessionId, DemoOperatorContext operator) {
        ManagedVoiceSession session = requireOwnedSession(voiceSessionId, operator);
        try {
            JaVoiceLlmBridge bridge = session.bridge();
            if (bridge != null) {
                bridge.abortActiveRun("voice-manual-interrupt");
            }
            session.handle().interrupt()
                    .orTimeout(interruptTimeout.toMillis(), TimeUnit.MILLISECONDS)
                    .join();
            session.touch(clock.instant());
            return new VoiceInterruptResponse(session.voiceSessionId(), true);
        } catch (IllegalStateException closedOrClosing) {
            throw new SessionConflictException(
                    voiceSessionId, "Voice session is closing or already closed");
        } catch (CompletionException failure) {
            throw translateAsyncActionFailure(voiceSessionId, failure);
        } catch (RuntimeException failure) {
            throw translateAsyncActionFailure(voiceSessionId, failure);
        }
    }

    /**
     * Injects text into an active voice session in either {@code chat} mode (full Ja Agent run) or
     * {@code echo} mode (direct TTS playback), optionally awaiting interruption first.
     */
    public VoiceSayResponse say(
            String voiceSessionId,
            String text,
            String mode,
            boolean interruptFirst,
            DemoOperatorContext operator) {
        if (text == null || text.isBlank()) {
            throw new IllegalArgumentException("text must not be blank");
        }
        String normalizedText = text.strip();
        String normalizedMode = mode == null || mode.isBlank()
                ? "chat"
                : mode.strip().toLowerCase(Locale.ROOT);
        if (!"chat".equals(normalizedMode) && !"echo".equals(normalizedMode)) {
            throw new IllegalArgumentException("mode must be 'chat' or 'echo'");
        }

        ManagedVoiceSession session = requireOwnedSession(voiceSessionId, operator);
        try {
            if (interruptFirst) {
                JaVoiceLlmBridge bridge = session.bridge();
                if (bridge != null) {
                    bridge.abortActiveRun("voice-say-interrupt");
                }
                session.handle().interrupt()
                        .orTimeout(interruptTimeout.toMillis(), TimeUnit.MILLISECONDS)
                        .join();
            }
            if ("echo".equals(normalizedMode)) {
                session.handle().say(normalizedText);
            } else {
                session.handle().generateReply(normalizedText);
            }
            session.touch(clock.instant());
            return new VoiceSayResponse(session.voiceSessionId(), normalizedMode, true);
        } catch (IllegalStateException closedOrClosing) {
            throw new SessionConflictException(
                    voiceSessionId, "Voice session is closing or already closed");
        } catch (CompletionException failure) {
            throw translateAsyncActionFailure(voiceSessionId, failure);
        } catch (RuntimeException failure) {
            throw translateAsyncActionFailure(voiceSessionId, failure);
        }
    }

    /**
     * Idempotently closes and reclaims an owned voice session.
     *
     * <p>Missing sessions return silently for idempotent DELETE semantics; sessions actively owned
     * by a different operator throw {@link DemoNotFoundException} so callers cannot terminate
     * another operator's room.
     */
    public void deleteSession(String voiceSessionId, DemoOperatorContext operator) {
        Objects.requireNonNull(operator, "operator");
        if (voiceSessionId == null || voiceSessionId.isBlank()) {
            return;
        }
        ManagedVoiceSession existing = activeSessions.get(voiceSessionId.strip());
        if (existing == null) {
            return;
        }
        if (!existing.isOwnedBy(operator)) {
            throw new DemoNotFoundException("Voice session not found: " + voiceSessionId);
        }
        cleanupManagedSession(existing, "operator-delete");
    }

    /** Returns the current count of active voice sessions (useful for tests and diagnostics). */
    public int activeSessionCount() {
        return activeSessions.size();
    }

    /** Returns the current reserved-slot count (equals {@link #activeSessionCount()} at rest). */
    int reservedSlotCount() {
        return reservedSlots.get();
    }

    /** Derives the isolated voice-partition {@link SessionKey} invisible to text-chat queries. */
    public static SessionKey voiceSessionKey(DemoOperatorContext operator, String voiceSessionId) {
        Objects.requireNonNull(operator, "operator");
        Objects.requireNonNull(voiceSessionId, "voiceSessionId");
        return new SessionKey(
                operator.tenantId(),
                operator.userId() + VOICE_PARTITION_SUFFIX,
                voiceSessionId);
    }

    /**
     * Gracefully drains active sessions, waits boundedly for any in-flight {@link #createSession}
     * calls to converge so gateway resources are not torn down mid-open, performs a final drain,
     * and closes shared executors and {@link VoiceRoomGateway}.
     */
    @PreDestroy
    @Override
    public void close() {
        if (!closed.compareAndSet(false, true)) {
            return;
        }
        drainActiveSessions("shutdown");
        awaitInFlightCreations(SHUTDOWN_INFLIGHT_WAIT);
        drainActiveSessions("shutdown-final");
        reaperScheduler.shutdownNow();
        cleanupExecutor.shutdown();
        try {
            roomGateway.close();
        } catch (RuntimeException error) {
            LOGGER.warn("Failed closing VoiceRoomGateway during shutdown: {}", error.getMessage());
        }
    }

    private void drainActiveSessions(String reason) {
        for (ManagedVoiceSession session : List.copyOf(activeSessions.values())) {
            cleanupManagedSession(session, reason);
        }
    }

    private void awaitInFlightCreations(Duration maxWait) {
        long deadlineNanos = System.nanoTime() + maxWait.toNanos();
        synchronized (inFlightMonitor) {
            while (inFlightCreations.get() > 0) {
                long remainingNanos = deadlineNanos - System.nanoTime();
                if (remainingNanos <= 0L) {
                    LOGGER.warn(
                            "Timed out waiting {} ms for {} in-flight voice session creation(s) during shutdown",
                            maxWait.toMillis(),
                            inFlightCreations.get());
                    return;
                }
                long waitMs = Math.max(1L, TimeUnit.NANOSECONDS.toMillis(remainingNanos));
                try {
                    inFlightMonitor.wait(waitMs);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    return;
                }
            }
        }
    }

    /**
     * Atomically transitions {@code WAITING_JOIN -> CLOSING} before reaping so a concurrent
     * participant join ({@code WAITING_JOIN -> ACTIVE}) and the timeout reaper can never race.
     */
    private void reapIfUnjoined(String voiceSessionId, ManagedVoiceSession session) {
        if (!session.tryClaimForReap()) {
            return;
        }
        LOGGER.info("Voice session {} timed out waiting for browser participant; reclaiming",
                voiceSessionId);
        session.recordError("等待浏览器加入语音房间超时，会话已自动回收", clock.instant());
        cleanupManagedSession(session, "join-timeout");
    }

    private void cleanupManagedSession(ManagedVoiceSession session, String reason) {
        session.markClosing();
        if (!session.markReleased()) {
            return;
        }
        activeSessions.remove(session.voiceSessionId(), session);
        reservedSlots.decrementAndGet();
        session.cancelJoinTimeout();
        JaVoiceLlmBridge bridge = session.bridge();
        if (bridge != null) {
            bridge.abortActiveRun("voice-session-" + reason);
        }
        closeQuietly(session.handle());
    }

    private static RuntimeException translateAsyncActionFailure(
            String voiceSessionId, RuntimeException failure) {
        Throwable cause = failure.getCause();
        if (cause instanceof IllegalStateException) {
            return new SessionConflictException(
                    voiceSessionId, "Voice session is closing or already closed");
        }
        if (cause instanceof TimeoutException) {
            return new ResponseStatusException(
                    HttpStatus.GATEWAY_TIMEOUT, "Voice interrupt timed out");
        }
        return failure;
    }

    private ManagedVoiceSession requireOwnedSession(
            String voiceSessionId, DemoOperatorContext operator) {
        Objects.requireNonNull(operator, "operator");
        if (voiceSessionId == null || voiceSessionId.isBlank()) {
            throw new DemoNotFoundException("Voice session not found");
        }
        ManagedVoiceSession session = activeSessions.get(voiceSessionId.strip());
        if (session == null || !session.isOwnedBy(operator)) {
            throw new DemoNotFoundException("Voice session not found: " + voiceSessionId);
        }
        return session;
    }

    private boolean tryReserveSlot(int maxSessions) {
        while (true) {
            int current = reservedSlots.get();
            if (current >= maxSessions) {
                return false;
            }
            if (reservedSlots.compareAndSet(current, current + 1)) {
                return true;
            }
        }
    }

    private void ensureOpen() {
        if (closed.get()) {
            throw new ResponseStatusException(
                    HttpStatus.SERVICE_UNAVAILABLE, "Voice session manager is shutting down");
        }
    }

    private static String sanitizePrefix(String prefix) {
        if (prefix == null || prefix.isBlank()) {
            return "ja-voice";
        }
        String cleaned = prefix.strip().replaceAll("[^a-zA-Z0-9_-]", "");
        return cleaned.isEmpty() ? "ja-voice" : cleaned;
    }

    private static String sanitizeIdentity(String identity) {
        if (identity == null || identity.isBlank()) {
            return "ja-voice-agent";
        }
        return identity.strip();
    }

    private static void closeQuietly(AutoCloseable resource) {
        if (resource == null) {
            return;
        }
        try {
            resource.close();
        } catch (Exception ignored) {
            // Best-effort cleanup.
        }
    }

    /** Atomic per-session lifecycle state machine eliminating join/reaper/startup races. */
    private enum LifecycleState {
        OPENING,
        WAITING_JOIN,
        ACTIVE,
        CLOSING
    }

    /**
     * Mutable per-session tracking record pre-allocated before {@code openSession()} so early
     * LiveKit callbacks are captured and lifecycle transitions remain strictly atomic.
     */
    private static final class ManagedVoiceSession {
        private final String voiceSessionId;
        private final String roomName;
        private final DemoOperatorContext owner;
        private final Instant createdAt;
        private final AtomicReference<LifecycleState> lifecycle =
                new AtomicReference<>(LifecycleState.OPENING);
        private final AtomicBoolean released = new AtomicBoolean();
        private final AtomicBoolean agentStateObserved = new AtomicBoolean();
        private final AtomicReference<VoiceRoomHandle> handleRef = new AtomicReference<>();
        private final AtomicReference<JaVoiceLlmBridge> bridgeRef = new AtomicReference<>();
        private final AtomicReference<ScheduledFuture<?>> joinTimeoutTask = new AtomicReference<>();

        private volatile String agentState = "initializing";
        private volatile Instant lastActivityAt;
        private volatile String errorMessage;

        private ManagedVoiceSession(
                String voiceSessionId,
                String roomName,
                DemoOperatorContext owner,
                Instant createdAt) {
            this.voiceSessionId = voiceSessionId;
            this.roomName = roomName;
            this.owner = owner;
            this.createdAt = createdAt;
            this.lastActivityAt = createdAt;
        }

        private String voiceSessionId() {
            return voiceSessionId;
        }

        private void attachHandle(VoiceRoomHandle handle) {
            handleRef.set(handle);
        }

        private VoiceRoomHandle handle() {
            return handleRef.get();
        }

        private void attachBridge(JaVoiceLlmBridge bridge) {
            bridgeRef.set(bridge);
        }

        private JaVoiceLlmBridge bridge() {
            return bridgeRef.get();
        }

        /** Maps internal atomic lifecycle states onto the external REST status contract. */
        private String state() {
            return switch (lifecycle.get()) {
                case OPENING, WAITING_JOIN -> "CONNECTING";
                case ACTIVE -> "ACTIVE";
                case CLOSING -> "CLOSED";
            };
        }

        private boolean isOwnedBy(DemoOperatorContext operator) {
            return owner.tenantId().equals(operator.tenantId())
                    && owner.userId().equals(operator.userId());
        }

        private boolean hasParticipantJoined() {
            return lifecycle.get() == LifecycleState.ACTIVE;
        }

        /** Transitions {@code OPENING -> WAITING_JOIN} unless an early join already reached {@code ACTIVE}. */
        private void markOpenComplete() {
            lifecycle.compareAndSet(LifecycleState.OPENING, LifecycleState.WAITING_JOIN);
        }

        /** Populates initial agent state only if no earlier callback has already observed a transition. */
        private void syncInitialAgentState(AgentState initialAgentState) {
            if (initialAgentState == null || lifecycle.get() == LifecycleState.CLOSING) {
                return;
            }
            if (agentStateObserved.compareAndSet(false, true)) {
                agentState = initialAgentState.name().toLowerCase(Locale.ROOT);
            }
        }

        /** Atomically promotes {@code OPENING}/{@code WAITING_JOIN} to {@code ACTIVE} on join. */
        private void markParticipantJoined(Instant now) {
            while (true) {
                LifecycleState current = lifecycle.get();
                if (current == LifecycleState.CLOSING) {
                    return;
                }
                if (current == LifecycleState.ACTIVE) {
                    lastActivityAt = now;
                    return;
                }
                if (lifecycle.compareAndSet(current, LifecycleState.ACTIVE)) {
                    cancelJoinTimeout();
                    lastActivityAt = now;
                    return;
                }
            }
        }

        /** Atomically claims an unjoined session for timeout reclamation via CAS. */
        private boolean tryClaimForReap() {
            boolean claimed = lifecycle.compareAndSet(
                    LifecycleState.WAITING_JOIN, LifecycleState.CLOSING);
            if (claimed) {
                agentState = "closed";
            }
            return claimed;
        }

        private void onAgentStateChanged(AgentState nextState, Instant now) {
            if (nextState == null) {
                return;
            }
            if (lifecycle.get() == LifecycleState.CLOSING && nextState != AgentState.CLOSED) {
                return;
            }
            agentStateObserved.set(true);
            agentState = nextState.name().toLowerCase(Locale.ROOT);
            lastActivityAt = now;
            if (nextState == AgentState.CLOSED) {
                lifecycle.set(LifecycleState.CLOSING);
            }
        }

        private void recordError(String message, Instant now) {
            errorMessage = message;
            lastActivityAt = now;
        }

        private void touch(Instant now) {
            lastActivityAt = now;
        }

        private void setJoinTimeoutTask(ScheduledFuture<?> task) {
            joinTimeoutTask.set(task);
            LifecycleState current = lifecycle.get();
            if (current == LifecycleState.ACTIVE || current == LifecycleState.CLOSING) {
                cancelJoinTimeout();
            }
        }

        private void cancelJoinTimeout() {
            ScheduledFuture<?> task = joinTimeoutTask.getAndSet(null);
            if (task != null) {
                task.cancel(false);
            }
        }

        private void markClosing() {
            lifecycle.set(LifecycleState.CLOSING);
            agentState = "closed";
        }

        private boolean markReleased() {
            return released.compareAndSet(false, true);
        }

        private VoiceSessionStatusResponse toStatusResponse() {
            return new VoiceSessionStatusResponse(
                    voiceSessionId,
                    roomName,
                    state(),
                    agentState,
                    createdAt,
                    lastActivityAt,
                    errorMessage);
        }
    }
}
