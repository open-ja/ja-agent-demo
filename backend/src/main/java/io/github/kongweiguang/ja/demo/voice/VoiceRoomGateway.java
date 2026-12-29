/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.voice;

import io.github.kongweiguang.livekit.agents.Agent;
import io.github.kongweiguang.livekit.agents.AgentSession;
import io.github.kongweiguang.livekit.agents.AgentState;
import io.github.kongweiguang.livekit.agents.SessionEvent;
import io.github.kongweiguang.livekit.agents.SessionOptions;
import io.github.kongweiguang.livekit.agents.eot.smartturn.SmartTurnDetector;
import io.github.kongweiguang.livekit.agents.eot.smartturn.SmartTurnModelDownloader;
import io.github.kongweiguang.livekit.agents.model.Llm;
import io.github.kongweiguang.livekit.agents.model.Stt;
import io.github.kongweiguang.livekit.agents.model.TurnDetector;
import io.github.kongweiguang.livekit.agents.model.Tts;
import io.github.kongweiguang.livekit.agents.roomio.RoomOptions;
import io.github.kongweiguang.livekit.agents.vad.silero.SileroVad;
import io.github.kongweiguang.livekit.agents.voice.EndpointingOptions;
import io.github.kongweiguang.livekit.agents.voice.InterruptionOptions;
import io.github.kongweiguang.livekit.agents.voice.TurnHandlingOptions;
import io.github.kongweiguang.livekit.agents.voice.TurnMode;
import io.github.kongweiguang.livekit.rtc.LiveKitRtc;
import io.github.kongweiguang.livekit.rtc.Room;
import java.nio.file.Path;
import java.time.Duration;
import java.util.Objects;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Consumer;
import java.util.function.Function;
import okhttp3.OkHttpClient;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Testable gateway encapsulating LiveKit {@link Room} and {@link AgentSession} creation,
 * connection, shared ONNX VAD/EOT lazy loading, and safe asynchronous teardown.
 *
 * <p><strong>Critical LiveKit runtime invariants enforced here:</strong>
 * <ul>
 *   <li>Imports {@link io.github.kongweiguang.livekit.agents.roomio.RoomOptions} (never
 *       {@code rtc.RoomOptions}) and connects using two-argument {@code room.connect(url, token)}.
 *   <li>{@link AgentSession#close()} does not close caller-owned {@link Room} instances; this
 *       gateway attaches {@code session.closed().whenCompleteAsync(...)} off the
 *       {@code EventDispatcher} thread to guarantee {@link Room#close()} never deadlocks.
 *   <li>Registers one JVM shutdown hook calling {@link LiveKitRtc#shutdown()} only when a real
 *       native {@link Room} is first instantiated, preventing {@code @PreDestroy} in multi-context
 *       {@code @SpringBootTest} suites from permanently poisoning the JVM-wide FFI singleton.
 * </ul>
 *
 * @author kongweiguang
 */
public interface VoiceRoomGateway extends AutoCloseable {

    /** Opens a connected LiveKit room and starts the bound {@link AgentSession}. */
    VoiceRoomHandle openSession(OpenRoomRequest request);

    /** Returns the active EOT mode label for status diagnostics without triggering native loads. */
    String effectiveEotMode();

    @Override
    void close();

    /** Parameters required to connect one LiveKit agent room and start its {@link AgentSession}. */
    record OpenRoomRequest(
            String voiceSessionId,
            String livekitUrl,
            String roomName,
            String agentToken,
            String participantIdentity,
            String language,
            String voice,
            String greeting,
            String avatarId,
            Function<VoiceEventPublisher, Llm> llmFactory,
            Runnable onParticipantJoined,
            Consumer<AgentState> onAgentStateChanged,
            Consumer<String> onError) {
        public OpenRoomRequest {
            Objects.requireNonNull(voiceSessionId, "voiceSessionId");
            Objects.requireNonNull(livekitUrl, "livekitUrl");
            Objects.requireNonNull(roomName, "roomName");
            Objects.requireNonNull(agentToken, "agentToken");
            Objects.requireNonNull(participantIdentity, "participantIdentity");
            Objects.requireNonNull(llmFactory, "llmFactory");
        }
    }

    /** Lifecycle handle representing one active LiveKit room + {@link AgentSession} pair. */
    interface VoiceRoomHandle extends AutoCloseable {
        /** Returns the latest observed agent state. */
        AgentState agentState();

        /** Completes once the underlying session and room teardown have finished. */
        CompletableFuture<Void> closed();

        /** Interrupts active speech/thinking and completes once the output barrier drains. */
        CompletableFuture<Void> interrupt();

        /** Schedules direct TTS playback without invoking the LLM. */
        void say(String text);

        /** Submits user text into the agent pipeline to trigger a full LLM + TTS reply. */
        void generateReply(String text);

        /** Idempotently closes both the {@link AgentSession} and caller-owned {@link Room}. */
        @Override
        void close();
    }

    /** Production LiveKit Direct Room gateway with lazy shared ONNX VAD/EOT initialization. */
    final class LiveKitVoiceRoomGateway implements VoiceRoomGateway {
        private static final Logger LOGGER = LoggerFactory.getLogger(LiveKitVoiceRoomGateway.class);
        private static final Duration CONNECT_TIMEOUT = Duration.ofSeconds(10);
        private static final Duration START_TIMEOUT = Duration.ofSeconds(10);
        private static final AtomicBoolean NATIVE_SHUTDOWN_HOOK_REGISTERED = new AtomicBoolean();

        private record PipelineResources(
                OkHttpClient speechHttpClient,
                SileroVad vad,
                TurnDetector turnDetector) {
        }

        private final VoiceProperties properties;
        private final VoiceMediaSink mediaSink;
        private final Object pipelineInitLock = new Object();
        private final ExecutorService cleanupExecutor = Executors.newVirtualThreadPerTaskExecutor();
        private final AtomicBoolean closed = new AtomicBoolean();

        private volatile PipelineResources pipelineResources;
        private volatile boolean eotAttempted;

        public LiveKitVoiceRoomGateway(VoiceProperties properties, VoiceMediaSink mediaSink) {
            this.properties = Objects.requireNonNull(properties, "properties");
            this.mediaSink = mediaSink == null ? VoiceMediaSink.directRoom() : mediaSink;
        }

        @Override
        public String effectiveEotMode() {
            if (!properties.getPipeline().isEotEnabled()) {
                return "disabled";
            }
            PipelineResources resources = pipelineResources;
            if (eotAttempted && (resources == null || resources.turnDetector() == null)) {
                return "vad-fallback";
            }
            return "smart-turn-v3";
        }

        /**
         * Connects a LiveKit room and starts its {@link AgentSession} using a single immutable
         * {@link PipelineResources} snapshot. Once {@link LiveKitRoomHandle} is constructed, error
         * recovery routes exclusively through {@code handle.close()} to prevent concurrent
         * double-closing of the native {@link Room} and participant listener.
         */
        @Override
        public VoiceRoomHandle openSession(OpenRoomRequest request) {
            Objects.requireNonNull(request, "request");
            if (closed.get()) {
                throw new IllegalStateException("VoiceRoomGateway is closed");
            }
            PipelineResources resources = ensurePipelineResources();
            registerNativeShutdownHookOnce();

            Room room = null;
            AgentSession session = null;
            AutoCloseable participantListener = null;
            LiveKitRoomHandle handle = null;
            try {
                room = new Room();
                room.connect(request.livekitUrl(), request.agentToken())
                        .orTimeout(CONNECT_TIMEOUT.toMillis(), TimeUnit.MILLISECONDS)
                        .join();

                final Room connectedRoom = room;
                if (request.onParticipantJoined() != null) {
                    participantListener = connectedRoom.onParticipantConnected(participant -> {
                        if (request.participantIdentity().equals(participant.identity())) {
                            request.onParticipantJoined().run();
                        }
                    });
                    if (connectedRoom.remoteParticipants().containsKey(request.participantIdentity())) {
                        request.onParticipantJoined().run();
                    }
                }

                VoiceEventPublisher publisher = VoiceEventPublisher.forRoom(connectedRoom);
                Llm llm = request.llmFactory().apply(publisher);
                SessionOptions sessionOptions = buildSessionOptions(request, llm, resources);
                session = new AgentSession(sessionOptions);

                session.onEvent(event -> handleSessionEvent(event, request));

                Agent agent = buildAgent(request);
                RoomOptions baseRoomOptions = RoomOptions.builder()
                        .participantIdentity(request.participantIdentity())
                        .outputSampleRate(VoiceSpeechProviders.TTS_SAMPLE_RATE)
                        .outputChannels(VoiceSpeechProviders.TTS_CHANNELS)
                        .textInputEnabled(true)
                        .transcriptionEnabled(true)
                        .syncTranscription(true)
                        .closeOnDisconnect(true)
                        .outputSubscriberTimeout(Duration.ZERO)
                        .build();
                RoomOptions effectiveRoomOptions =
                        mediaSink.customizeRoomOptions(baseRoomOptions, request.avatarId());

                handle = new LiveKitRoomHandle(session, connectedRoom, participantListener);
                LiveKitRoomHandle createdHandle = handle;
                session.closed().whenCompleteAsync(
                        (ignored, err) -> createdHandle.closeRoomAfterSessionClosed(),
                        cleanupExecutor);

                session.start(agent, connectedRoom, effectiveRoomOptions)
                        .orTimeout(START_TIMEOUT.toMillis(), TimeUnit.MILLISECONDS)
                        .join();
                return handle;
            } catch (Throwable failure) {
                if (handle != null) {
                    closeQuietly(handle);
                } else {
                    closeQuietly(participantListener);
                    closeQuietly(session);
                    closeQuietly(room);
                }
                throw failure instanceof RuntimeException runtime
                        ? runtime
                        : new IllegalStateException(
                                "Failed to open LiveKit voice session: " + failure.getMessage(),
                                failure);
            }
        }

        @Override
        public void close() {
            if (!closed.compareAndSet(false, true)) {
                return;
            }
            synchronized (pipelineInitLock) {
                PipelineResources resources = pipelineResources;
                pipelineResources = null;
                if (resources != null) {
                    closeQuietly(resources.turnDetector());
                    closeQuietly(resources.vad());
                    VoiceSpeechProviders.closeHttpClient(resources.speechHttpClient());
                }
            }
            cleanupExecutor.shutdown();
        }

        /**
         * Initializes HTTP client, Silero VAD, and optional SmartTurnDetector together under
         * {@code pipelineInitLock} and publishes them as one immutable volatile record so
         * concurrent {@link #openSession} calls never observe a partially initialized pipeline.
         */
        private PipelineResources ensurePipelineResources() {
            PipelineResources current = pipelineResources;
            if (current != null) {
                return current;
            }
            synchronized (pipelineInitLock) {
                if (closed.get()) {
                    throw new IllegalStateException("VoiceRoomGateway is closed");
                }
                if (pipelineResources != null) {
                    return pipelineResources;
                }
                OkHttpClient httpClient = VoiceSpeechProviders.defaultHttpClient();
                SileroVad vad = null;
                TurnDetector turnDetector = null;
                try {
                    vad = SileroVad.load();
                    if (properties.getPipeline().isEotEnabled()) {
                        eotAttempted = true;
                        turnDetector = tryLoadSmartTurn();
                    }
                    PipelineResources initialized =
                            new PipelineResources(httpClient, vad, turnDetector);
                    pipelineResources = initialized;
                    return initialized;
                } catch (Throwable failure) {
                    closeQuietly(turnDetector);
                    closeQuietly(vad);
                    VoiceSpeechProviders.closeHttpClient(httpClient);
                    throw failure;
                }
            }
        }

        private TurnDetector tryLoadSmartTurn() {
            String explicitDir = properties.getPipeline().getSmartTurnModelDir();
            try {
                if (explicitDir != null && !explicitDir.isBlank()) {
                    return SmartTurnDetector.fromDirectory(Path.of(explicitDir.strip()));
                }
                return SmartTurnDetector.downloadAndLoad(
                        SmartTurnModelDownloader.defaultCacheDirectory());
            } catch (Exception failure) {
                LOGGER.warn("Smart Turn v3.2 unavailable; degrading gracefully to Silero VAD mode: {}",
                        failure.getMessage());
                return null;
            }
        }

        private SessionOptions buildSessionOptions(
                OpenRoomRequest request, Llm llm, PipelineResources resources) {
            VoiceProperties.Speech speech = properties.getSpeech();
            String effectiveLanguage = request.language() == null || request.language().isBlank()
                    ? speech.getLanguage()
                    : request.language().strip();
            String effectiveVoice = request.voice() == null || request.voice().isBlank()
                    ? speech.getTtsVoice()
                    : request.voice().strip();

            VoiceSpeechProviders.BatchSttAdapter batchStt = new VoiceSpeechProviders.BatchSttAdapter(
                    resources.speechHttpClient(),
                    speech.getBaseUrl(),
                    speech.getApiKey(),
                    speech.getSttModel());
            VoiceSpeechProviders.StreamingTtsAdapter tts = new VoiceSpeechProviders.StreamingTtsAdapter(
                    resources.speechHttpClient(),
                    speech.getBaseUrl(),
                    speech.getApiKey(),
                    speech.getTtsModel(),
                    effectiveVoice);

            return SessionOptions.builder()
                    .vad(resources.vad())
                    .stt(Stt.adaptWithVad(batchStt, resources.vad()))
                    .sttOptions(new Stt.SttOptions(effectiveLanguage, true))
                    .llm(llm)
                    .tts(tts)
                    .ttsOptions(new Tts.TtsOptions(effectiveLanguage, effectiveVoice))
                    .turnHandling(TurnHandlingOptions.builder()
                            .turnMode(TurnMode.AUTO)
                            .turnDetector(resources.turnDetector())
                            .endpointing(EndpointingOptions.dynamic(
                                    Duration.ofMillis(300), Duration.ofMillis(2500)))
                            .interruption(InterruptionOptions.builder()
                                    .enabled(true)
                                    .minDuration(Duration.ofMillis(400))
                                    .minWords(0)
                                    .resumeFalseInterruption(true)
                                    .falseInterruptionTimeout(Duration.ofSeconds(2))
                                    .backchannelBoundary(
                                            Duration.ofSeconds(1), Duration.ofSeconds(1))
                                    .build())
                            .build())
                    .sessionCloseTimeout(properties.getPipeline().getSessionCloseTimeout())
                    .build();
        }

        private static Agent buildAgent(OpenRoomRequest request) {
            String greeting = request.greeting();
            return Agent.builder()
                    .id("ja-voice-" + request.voiceSessionId())
                    .onEnter(ctx -> {
                        if (greeting != null && !greeting.isBlank()) {
                            // Fire-and-forget: browser has not necessarily joined when onEnter runs.
                            ctx.session().say(greeting);
                        }
                    })
                    .build();
        }

        private static void handleSessionEvent(SessionEvent event, OpenRoomRequest request) {
            if (event instanceof SessionEvent.AgentStateChanged stateChanged
                    && request.onAgentStateChanged() != null) {
                request.onAgentStateChanged().accept(stateChanged.state());
            } else if (event instanceof SessionEvent.ErrorOccurred errorOccurred
                    && request.onError() != null) {
                Throwable cause = errorOccurred.error();
                String message = cause == null || cause.getMessage() == null
                        ? "Voice pipeline error"
                        : cause.getMessage();
                request.onError().accept(message);
            }
        }

        private static void registerNativeShutdownHookOnce() {
            if (NATIVE_SHUTDOWN_HOOK_REGISTERED.compareAndSet(false, true)) {
                Runtime.getRuntime().addShutdownHook(
                        new Thread(LiveKitRtc::shutdown, "livekit-rtc-shutdown"));
            }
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
    }

    /** Concrete {@link VoiceRoomHandle} pairing an {@link AgentSession} with its caller-owned {@link Room}. */
    final class LiveKitRoomHandle implements VoiceRoomHandle {
        private static final Duration ROOM_CLOSE_AWAIT_TIMEOUT = Duration.ofSeconds(2);

        private final AgentSession session;
        private final Room room;
        private final AutoCloseable participantListener;
        private final CompletableFuture<Void> roomClosedDone = new CompletableFuture<>();
        private final CompletableFuture<Void> closedFuture = new CompletableFuture<>();
        private final AtomicBoolean roomClosed = new AtomicBoolean();

        LiveKitRoomHandle(
                AgentSession session, Room room, AutoCloseable participantListener) {
            this.session = Objects.requireNonNull(session, "session");
            this.room = Objects.requireNonNull(room, "room");
            this.participantListener = participantListener;
        }

        @Override
        public AgentState agentState() {
            return session.state();
        }

        @Override
        public CompletableFuture<Void> closed() {
            return closedFuture;
        }

        @Override
        public CompletableFuture<Void> interrupt() {
            return session.interrupt();
        }

        @Override
        public void say(String text) {
            session.say(text);
        }

        @Override
        public void generateReply(String text) {
            session.generateReply(text);
        }

        /**
         * Closes the session and awaits native {@link Room} teardown (bounded to 2 seconds) even
         * when an asynchronous {@code session.closed()} callback won the teardown CAS first.
         */
        @Override
        public void close() {
            try {
                session.close();
            } finally {
                closeRoomAfterSessionClosed();
                try {
                    roomClosedDone.get(ROOM_CLOSE_AWAIT_TIMEOUT.toMillis(), TimeUnit.MILLISECONDS);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                } catch (Exception ignored) {
                    // Bounded wait prevents shutdown from hanging indefinitely on a wedged room.
                }
            }
        }

        void closeRoomAfterSessionClosed() {
            if (roomClosed.compareAndSet(false, true)) {
                try {
                    if (participantListener != null) {
                        participantListener.close();
                    }
                } catch (Exception ignored) {
                    // Best-effort listener removal.
                }
                try {
                    room.close();
                } catch (RuntimeException ignored) {
                    // Best-effort native room close.
                } finally {
                    roomClosedDone.complete(null);
                    closedFuture.complete(null);
                }
            }
        }
    }
}
