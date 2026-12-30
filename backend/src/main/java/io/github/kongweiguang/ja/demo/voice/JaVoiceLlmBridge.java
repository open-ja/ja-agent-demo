/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.voice;

import io.github.kongweiguang.ja.agent.event.AgentEvent;
import io.github.kongweiguang.ja.agent.run.AgentRun;
import io.github.kongweiguang.ja.agent.run.RunState;
import io.github.kongweiguang.ja.agent.session.SessionBusyException;
import io.github.kongweiguang.ja.agent.session.SessionKey;
import io.github.kongweiguang.ja.agent.store.CancelResult;
import io.github.kongweiguang.ja.ai.model.AssistantMessage;
import io.github.kongweiguang.ja.ai.model.ContentBlock;
import io.github.kongweiguang.ja.ai.model.TextContent;
import io.github.kongweiguang.ja.ai.stream.AssistantMessageEvent;
import io.github.kongweiguang.ja.ai.stream.EventSubscriber;
import io.github.kongweiguang.ja.ai.stream.SequencedEvent;
import io.github.kongweiguang.ja.demo.application.DemoRuntimeManager;
import io.github.kongweiguang.ja.demo.voice.VoiceEventPublisher.VoiceEventPayload;
import io.github.kongweiguang.livekit.agents.CancellationToken;
import io.github.kongweiguang.livekit.agents.chat.ChatContext;
import io.github.kongweiguang.livekit.agents.chat.ChatItem;
import io.github.kongweiguang.livekit.agents.chat.ChatItem.ChatMessage;
import io.github.kongweiguang.livekit.agents.chat.ChatRole;
import io.github.kongweiguang.livekit.agents.model.AsyncStream;
import io.github.kongweiguang.livekit.agents.model.Llm;
import java.time.Duration;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.UUID;
import java.util.concurrent.CancellationException;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import java.util.concurrent.locks.ReentrantLock;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Plain {@link Llm} bridge connecting a LiveKit {@code AgentSession} directly to a real Ja 0.3.6
 * {@code AgentSession} / {@code AgentRun}.
 *
 * <p><strong>Key design invariants:</strong>
 * <ul>
 *   <li>Intentionally implements plain {@link Llm} (never {@code SpeculativeLlm}) so Ja tools
 *       never execute speculatively before a user turn is formally committed.
 *   <li>Extracts only the latest {@link ChatRole#USER} message from {@link ChatContext}; Ja's own
 *       isolated voice {@code AgentSession} owns multi-turn conversation memory so the two systems
 *       never duplicate history.
 *   <li>Resolves the active Ja runtime generation per turn through {@link VoiceRunBackend} (backed
 *       by {@link DemoRuntimeManager}), so config hot-swaps take effect automatically on the next
 *       turn.
 *   <li>Eliminates barge-in {@link SessionBusyException} races by tracking the previous turn's
 *       terminal convergence future and waiting boundedly (while honoring the new turn's
 *       {@link CancellationToken}) before admitting the replacement run.
 *   <li>Never blocks on {@code run.result().join()} when {@link AgentEvent.RunSuspended} or
 *       {@link AgentEvent.RunOutcomeUnknown} occurs; emits a concise spoken explanation, publishes
 *       a best-effort {@code ja.voice.event}, and completes the speech stream immediately.
 * </ul>
 *
 * @author kongweiguang
 */
public final class JaVoiceLlmBridge implements Llm {
    private static final Logger LOGGER = LoggerFactory.getLogger(JaVoiceLlmBridge.class);

    static final String HITL_FALLBACK_SPEECH =
            "这个操作需要人工确认，当前语音模式暂不直接执行，请稍后处理。";
    private static final int STREAM_CHANNEL_CAPACITY = 256;
    private static final Duration PREVIOUS_RUN_DRAIN_TIMEOUT = Duration.ofSeconds(4);
    private static final int BUSY_RETRY_ATTEMPTS = 12;
    private static final long BUSY_RETRY_MILLIS = 40L;

    private static final Map<String, String> TOOL_LABELS = Map.of(
            "system_time", "获取当前时间",
            "calculate", "执行数学计算",
            "server_metrics", "查询服务运行指标",
            "knowledge_search", "检索知识库",
            "query_order", "查询订单详情",
            "check_inventory", "核验商品库存",
            "read_skill", "读取专业技能文档");

    private final VoiceRunBackend backend;
    private final SessionKey voiceSessionKey;
    private final String actor;
    private final VoiceEventPublisher eventPublisher;
    private final Duration previousRunDrainTimeout;
    private final int streamChannelCapacity;
    private final ReentrantLock turnAdmissionLock = new ReentrantLock();
    private final AtomicLong turnSequence = new AtomicLong();
    private final AtomicReference<ActiveTurn> activeTurnRef = new AtomicReference<>();

    /** Narrow seam enabling both real {@link DemoRuntimeManager} runs and deterministic unit tests. */
    public interface VoiceRunBackend {
        /** Starts a voice turn on the current Ja runtime generation. */
        AgentRun<?> startVoiceRun(SessionKey voiceSessionKey, String text, String operationKey);

        /** Durably requests cancellation of an in-flight voice run. */
        Optional<CancelResult> cancelVoiceRun(
                SessionKey voiceSessionKey, String runId, String actor, String reason);

        /** Adapts the shared {@link DemoRuntimeManager} without caching any {@code AgentRuntime}. */
        static VoiceRunBackend fromRuntimeManager(DemoRuntimeManager manager) {
            Objects.requireNonNull(manager, "manager");
            return new VoiceRunBackend() {
                @Override
                public AgentRun<?> startVoiceRun(
                        SessionKey key, String text, String operationKey) {
                    return manager.startVoiceRun(key, text, operationKey);
                }

                @Override
                public Optional<CancelResult> cancelVoiceRun(
                        SessionKey key, String runId, String actor, String reason) {
                    return manager.cancelVoiceRun(key, runId, actor, reason);
                }
            };
        }
    }

    /** Creates a bridge backed by the live hot-swappable {@link DemoRuntimeManager}. */
    public JaVoiceLlmBridge(
            DemoRuntimeManager runtimeManager,
            SessionKey voiceSessionKey,
            String actor,
            VoiceEventPublisher eventPublisher) {
        this(
                VoiceRunBackend.fromRuntimeManager(runtimeManager),
                voiceSessionKey,
                actor,
                eventPublisher,
                PREVIOUS_RUN_DRAIN_TIMEOUT);
    }

    /** Creates a bridge with explicit backend and drain timeout (primarily for unit tests). */
    public JaVoiceLlmBridge(
            VoiceRunBackend backend,
            SessionKey voiceSessionKey,
            String actor,
            VoiceEventPublisher eventPublisher,
            Duration previousRunDrainTimeout) {
        this(
                backend,
                voiceSessionKey,
                actor,
                eventPublisher,
                previousRunDrainTimeout,
                STREAM_CHANNEL_CAPACITY);
    }

    /**
     * Package-private constructor allowing deterministic channel-backpressure tests without
     * relaxing production defaults.
     */
    JaVoiceLlmBridge(
            VoiceRunBackend backend,
            SessionKey voiceSessionKey,
            String actor,
            VoiceEventPublisher eventPublisher,
            Duration previousRunDrainTimeout,
            int streamChannelCapacity) {
        this.backend = Objects.requireNonNull(backend, "backend");
        this.voiceSessionKey = Objects.requireNonNull(voiceSessionKey, "voiceSessionKey");
        this.actor = actor == null || actor.isBlank() ? "voice-session" : actor.strip();
        this.eventPublisher = eventPublisher == null ? VoiceEventPublisher.noop() : eventPublisher;
        this.previousRunDrainTimeout = Objects.requireNonNull(
                previousRunDrainTimeout, "previousRunDrainTimeout");
        if (streamChannelCapacity < 1) {
            throw new IllegalArgumentException("streamChannelCapacity must be >= 1");
        }
        this.streamChannelCapacity = streamChannelCapacity;
    }

    /**
     * Starts one Ja Agent turn and streams sanitized spoken text deltas to LiveKit TTS.
     *
     * <p>Assigns a monotonic turn sequence synchronously on the caller thread so out-of-order
     * virtual-thread scheduling can never allow an older turn to supersede or cancel a newer one.
     */
    @Override
    public AsyncStream<LlmChunk> chat(LlmRequest request, CancellationToken cancellationToken) {
        Objects.requireNonNull(request, "request");
        Objects.requireNonNull(cancellationToken, "cancellationToken");
        if (cancellationToken.isCancelled()) {
            return AsyncStream.empty();
        }
        String latestUserText = extractLatestUserMessage(request.chatContext());
        if (latestUserText == null || latestUserText.isBlank()) {
            return AsyncStream.empty();
        }

        long sequence = turnSequence.incrementAndGet();
        AsyncStream.Channel<LlmChunk> out = AsyncStream.channel(streamChannelCapacity);
        Thread.ofVirtual()
                .name("ja-voice-llm-" + voiceSessionKey.sessionId())
                .start(() -> executeTurn(sequence, latestUserText, cancellationToken, out));
        return out;
    }

    /** Aborts any currently active Ja run when the owning voice session closes or resets. */
    public void abortActiveRun(String reason) {
        ActiveTurn current = activeTurnRef.get();
        if (current != null) {
            current.requestCancel(reason == null || reason.isBlank() ? "voice-session-closed" : reason);
        }
    }

    /** Extracts only the latest committed USER message so Ja owns multi-turn history. */
    static String extractLatestUserMessage(ChatContext chatContext) {
        if (chatContext == null) {
            return null;
        }
        var items = chatContext.items();
        for (int i = items.size() - 1; i >= 0; i--) {
            ChatItem item = items.get(i);
            if (item instanceof ChatMessage message && message.role() == ChatRole.USER) {
                String content = message.content();
                if (content != null && !content.isBlank()) {
                    return content.strip();
                }
            }
        }
        return null;
    }

    /**
     * Serializes turn admission per bridge instance via {@code turnAdmissionLock} and monotonic
     * {@code sequence} numbers so concurrent barge-in turns cannot race on {@code activeTurnRef}
     * or invoke {@code startVoiceRun} simultaneously. Releases the lock before subscribing so
     * event delivery never contends with admission, and closes {@code out} unconditionally on
     * cancellation to prevent channel wedges during final flush.
     */
    private void executeTurn(
            long sequence,
            String userText,
            CancellationToken cancellationToken,
            AsyncStream.Channel<LlmChunk> out) {
        AtomicReference<AutoCloseable> subscriptionRef = new AtomicReference<>();
        AtomicBoolean streamEnded = new AtomicBoolean();
        AtomicBoolean emittedAnyText = new AtomicBoolean();
        SpokenTextSanitizer sanitizer = new SpokenTextSanitizer();
        CompletableFuture<Void> tokenCancelled = new CompletableFuture<>();

        CancellationToken.Registration preStartReg = cancellationToken.onCancel(() -> {
            tokenCancelled.complete(null);
            streamEnded.set(true);
            out.close();
        });

        try {
            AgentRun<?> run;
            ActiveTurn currentTurn;
            CancellationToken.Registration activeReg;

            boolean lockHeld = false;
            try {
                while (!turnAdmissionLock.tryLock(25L, TimeUnit.MILLISECONDS)) {
                    if (cancellationToken.isCancelled() || sequence < turnSequence.get()) {
                        closeStreamUnconditionally(out, streamEnded);
                        return;
                    }
                }
                lockHeld = true;

                if (cancellationToken.isCancelled() || sequence < turnSequence.get()) {
                    closeStreamUnconditionally(out, streamEnded);
                    return;
                }
                if (!awaitPreviousTurnConvergence(cancellationToken, tokenCancelled)) {
                    closeStreamUnconditionally(out, streamEnded);
                    return;
                }
                if (cancellationToken.isCancelled() || sequence < turnSequence.get()) {
                    closeStreamUnconditionally(out, streamEnded);
                    return;
                }

                run = startRunWithBusyRetry(userText, cancellationToken);
                if (run == null || cancellationToken.isCancelled() || sequence < turnSequence.get()) {
                    if (run != null) {
                        cancelRunAsync(run, "voice-barge-in");
                    }
                    closeStreamUnconditionally(out, streamEnded);
                    return;
                }

                ActiveTurn existing = activeTurnRef.get();
                if (existing != null && existing.sequence() > sequence) {
                    cancelRunAsync(run, "voice-superseded");
                    closeStreamUnconditionally(out, streamEnded);
                    return;
                }

                CompletableFuture<Void> terminalFuture = new CompletableFuture<>();
                currentTurn = new ActiveTurn(sequence, run, terminalFuture);
                activeTurnRef.set(currentTurn);
                run.result().whenComplete((ignored, err) -> {
                    terminalFuture.complete(null);
                    activeTurnRef.compareAndSet(currentTurn, null);
                });

                activeReg = cancellationToken.onCancel(() -> {
                    streamEnded.set(true);
                    out.close();
                    closeQuietly(subscriptionRef.getAndSet(null));
                    currentTurn.requestCancel("voice-barge-in");
                });

                if (cancellationToken.isCancelled()) {
                    activeReg.close();
                    closeStreamUnconditionally(out, streamEnded);
                    currentTurn.requestCancel("voice-barge-in");
                    return;
                }
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                closeStreamUnconditionally(out, streamEnded);
                return;
            } finally {
                if (lockHeld) {
                    turnAdmissionLock.unlock();
                }
            }

            eventPublisher.publish(VoiceEventPayload.avatarCue(run.runId(), "thinking"));

            AutoCloseable subscription;
            try {
                subscription = run.events().subscribe(new EventSubscriber<>() {
                    @Override
                    public void onEvent(SequencedEvent<AgentEvent> sequenced) {
                        if (cancellationToken.isCancelled() || streamEnded.get()) {
                            return;
                        }
                        try {
                            handleAgentEvent(
                                    sequenced.event(),
                                    run,
                                    currentTurn,
                                    sanitizer,
                                    cancellationToken,
                                    out,
                                    emittedAnyText,
                                    streamEnded,
                                    subscriptionRef,
                                    activeReg);
                        } catch (CancellationException cancelled) {
                            closeStreamUnconditionally(out, streamEnded);
                            activeReg.close();
                            closeQuietly(subscriptionRef.getAndSet(null));
                        }
                    }

                    @Override
                    public void onError(Throwable error) {
                        if (streamEnded.compareAndSet(false, true)) {
                            if (cancellationToken.isCancelled()) {
                                out.close();
                            } else {
                                out.fail(error);
                            }
                        } else if (cancellationToken.isCancelled()) {
                            out.close();
                        }
                        activeReg.close();
                        closeQuietly(subscriptionRef.getAndSet(null));
                    }

                    @Override
                    public void onComplete() {
                        if (streamEnded.compareAndSet(false, true)) {
                            finishStream(sanitizer, null, out, cancellationToken, emittedAnyText);
                        } else if (cancellationToken.isCancelled()) {
                            out.close();
                        }
                        activeReg.close();
                        closeQuietly(subscriptionRef.getAndSet(null));
                    }
                });
            } catch (Throwable subscribeFailure) {
                activeReg.close();
                currentTurn.requestCancel("subscribe-failed");
                activeTurnRef.compareAndSet(currentTurn, null);
                currentTurn.terminalFuture().complete(null);
                closeStreamUnconditionally(out, streamEnded);
                LOGGER.warn("Failed subscribing to voice run {} events for session {}: {}",
                        run.runId(), voiceSessionKey.sessionId(), subscribeFailure.getMessage());
                return;
            }
            subscriptionRef.set(subscription);
            if (streamEnded.get() || cancellationToken.isCancelled()) {
                closeQuietly(subscriptionRef.getAndSet(null));
            }
        } catch (CancellationException cancelled) {
            closeStreamUnconditionally(out, streamEnded);
        } catch (Throwable failure) {
            if (streamEnded.compareAndSet(false, true)) {
                if (cancellationToken.isCancelled()) {
                    out.close();
                } else {
                    LOGGER.warn("Voice LLM turn failed for session {}: {}",
                            voiceSessionKey.sessionId(), failure.getMessage());
                    eventPublisher.publish(VoiceEventPayload.runError(
                            null, safeSummary(failure.getMessage(), "语音推理失败，请稍后重试")));
                    out.fail(failure);
                }
            } else if (cancellationToken.isCancelled()) {
                out.close();
            }
        } finally {
            preStartReg.close();
        }
    }

    private void handleAgentEvent(
            AgentEvent event,
            AgentRun<?> run,
            ActiveTurn currentTurn,
            SpokenTextSanitizer sanitizer,
            CancellationToken cancellationToken,
            AsyncStream.Channel<LlmChunk> out,
            AtomicBoolean emittedAnyText,
            AtomicBoolean streamEnded,
            AtomicReference<AutoCloseable> subscriptionRef,
            CancellationToken.Registration activeReg) {
        switch (event) {
            case AgentEvent.MessageDelta delta -> {
                if (delta.delta() instanceof AssistantMessageEvent.TextDelta textDelta) {
                    String cleaned = sanitizer.feed(textDelta.delta());
                    emitSanitized(cleaned, out, cancellationToken, emittedAnyText);
                }
            }
            case AgentEvent.DraftReset ignored -> sanitizer.reset();
            case AgentEvent.ToolExecutionStart toolStart -> eventPublisher.publish(
                    VoiceEventPayload.toolStart(
                            run.runId(),
                            toolStart.toolCallId(),
                            toolStart.toolName(),
                            describeTool(toolStart.toolName())));
            case AgentEvent.ToolExecutionEnd toolEnd -> eventPublisher.publish(
                    VoiceEventPayload.toolEnd(
                            run.runId(),
                            toolEnd.toolCallId(),
                            toolEnd.toolName(),
                            toolEnd.result().isError(),
                            describeTool(toolEnd.toolName())));
            case AgentEvent.RunSuspended ignored -> handleNonBlockingSuspension(
                    run,
                    currentTurn,
                    sanitizer,
                    "该操作需要人工确认，当前语音模式暂不直接执行。",
                    out,
                    streamEnded,
                    subscriptionRef,
                    activeReg);
            case AgentEvent.RunOutcomeUnknown ignored -> handleNonBlockingSuspension(
                    run,
                    currentTurn,
                    sanitizer,
                    "该操作状态待核对，当前语音模式暂不继续执行。",
                    out,
                    streamEnded,
                    subscriptionRef,
                    activeReg);
            case AgentEvent.RunCompleted completed -> {
                if (streamEnded.compareAndSet(false, true)) {
                    finishStream(sanitizer, completed, out, cancellationToken, emittedAnyText);
                } else if (cancellationToken.isCancelled()) {
                    out.close();
                }
                activeReg.close();
                closeQuietly(subscriptionRef.getAndSet(null));
            }
            case AgentEvent.RunFailed failed -> {
                if (streamEnded.compareAndSet(false, true)) {
                    if (failed.terminalState() == RunState.CANCELLED || cancellationToken.isCancelled()) {
                        out.close();
                    } else {
                        eventPublisher.publish(VoiceEventPayload.runError(
                                run.runId(),
                                safeSummary(failed.error().getMessage(), "本轮处理失败，请重试")));
                        out.fail(failed.error());
                    }
                }
                activeReg.close();
                closeQuietly(subscriptionRef.getAndSet(null));
            }
            default -> {
                // Other lifecycle milestones (budget, context usage, etc.) are intentionally ignored for speech.
            }
        }
    }

    /**
     * Completes the speech stream immediately on {@code RunSuspended} / {@code RunOutcomeUnknown}
     * without ever awaiting {@code run.result()}, then asynchronously cancels the parked run so
     * subsequent voice turns stay unblocked.
     */
    private void handleNonBlockingSuspension(
            AgentRun<?> run,
            ActiveTurn currentTurn,
            SpokenTextSanitizer sanitizer,
            String eventSummary,
            AsyncStream.Channel<LlmChunk> out,
            AtomicBoolean streamEnded,
            AtomicReference<AutoCloseable> subscriptionRef,
            CancellationToken.Registration activeReg) {
        if (streamEnded.compareAndSet(false, true)) {
            String trailing = sanitizer.flush();
            if (!trailing.isBlank()) {
                out.trySend(LlmChunk.text(trailing));
            }
            out.trySend(LlmChunk.text(HITL_FALLBACK_SPEECH));
            out.complete();
        }
        eventPublisher.publish(VoiceEventPayload.runSuspended(run.runId(), eventSummary));
        activeReg.close();
        closeQuietly(subscriptionRef.getAndSet(null));
        // Best-effort background cancellation so future turns in this voice session are not blocked.
        currentTurn.requestCancel("voice-hitl-unsupported");
    }

    private boolean awaitPreviousTurnConvergence(
            CancellationToken newTurnToken, CompletableFuture<Void> tokenCancelled) {
        ActiveTurn previous = activeTurnRef.get();
        if (previous == null || previous.terminalFuture().isDone()) {
            return true;
        }
        previous.requestCancel("voice-barge-in");
        long timeoutMs = Math.max(50L, previousRunDrainTimeout.toMillis());
        try {
            CompletableFuture.anyOf(previous.terminalFuture(), tokenCancelled)
                    .get(timeoutMs, TimeUnit.MILLISECONDS);
        } catch (TimeoutException timeout) {
            LOGGER.warn("Timed out waiting {} ms for previous voice run {} to converge",
                    timeoutMs, previous.run().runId());
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            return false;
        } catch (Exception ignored) {
            // Previous run failure does not prevent starting the next turn.
        }
        return !newTurnToken.isCancelled();
    }

    private AgentRun<?> startRunWithBusyRetry(String userText, CancellationToken token) {
        String opKey = "voice-" + UUID.randomUUID();
        for (int attempt = 0; attempt < BUSY_RETRY_ATTEMPTS; attempt++) {
            if (token.isCancelled()) {
                return null;
            }
            try {
                return backend.startVoiceRun(voiceSessionKey, userText, opKey);
            } catch (SessionBusyException busy) {
                if (attempt == BUSY_RETRY_ATTEMPTS - 1 || token.isCancelled()) {
                    throw busy;
                }
                try {
                    Thread.sleep(BUSY_RETRY_MILLIS);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    return null;
                }
            }
        }
        return null;
    }

    private void cancelRunAsync(AgentRun<?> run, String reason) {
        Thread.ofVirtual()
                .name("ja-voice-cancel-" + run.runId())
                .start(() -> {
                    try {
                        run.abort(reason);
                    } catch (RuntimeException ignored) {
                        // Best-effort local abort.
                    }
                    try {
                        backend.cancelVoiceRun(voiceSessionKey, run.runId(), actor, reason);
                    } catch (RuntimeException ignored) {
                        // Best-effort durable cancel.
                    }
                });
    }

    private static void emitSanitized(
            String text,
            AsyncStream.Channel<LlmChunk> out,
            CancellationToken cancellationToken,
            AtomicBoolean emittedAnyText) {
        if (text == null || text.isEmpty() || cancellationToken.isCancelled()) {
            return;
        }
        emittedAnyText.set(true);
        if (!out.trySend(LlmChunk.text(text))) {
            out.send(LlmChunk.text(text), cancellationToken);
        }
    }

    private static String extractFinalAssistantText(AgentEvent.RunCompleted completed) {
        if (completed == null || completed.result() == null) {
            return null;
        }
        AssistantMessage message = completed.result().finalMessage();
        if (message == null || message.content() == null) {
            return null;
        }
        StringBuilder sb = new StringBuilder();
        for (ContentBlock block : message.content()) {
            if (block instanceof TextContent text && text.text() != null) {
                sb.append(text.text());
            }
        }
        return sb.toString();
    }

    private static String describeTool(String toolName) {
        if (toolName == null || toolName.isBlank()) {
            return "执行工具";
        }
        return TOOL_LABELS.getOrDefault(toolName, "调用工具 " + toolName);
    }

    private static String safeSummary(String raw, String fallback) {
        if (raw == null || raw.isBlank()) {
            return fallback;
        }
        String trimmed = raw.strip();
        return trimmed.length() > 200 ? trimmed.substring(0, 200) + "..." : trimmed;
    }

    /**
     * Flushes trailing sanitizer state and optional final-message fallback while guaranteeing
     * {@code out} always terminates (completed or closed) even when barge-in interrupts a blocked
     * {@code out.send(...)} during flush.
     */
    private static void finishStream(
            SpokenTextSanitizer sanitizer,
            AgentEvent.RunCompleted completed,
            AsyncStream.Channel<LlmChunk> out,
            CancellationToken cancellationToken,
            AtomicBoolean emittedAnyText) {
        try {
            if (cancellationToken.isCancelled()) {
                out.close();
                return;
            }
            emitSanitized(sanitizer.flush(), out, cancellationToken, emittedAnyText);
            if (completed != null && !emittedAnyText.get() && !cancellationToken.isCancelled()) {
                String fallback = extractFinalAssistantText(completed);
                if (fallback != null && !fallback.isBlank()) {
                    SpokenTextSanitizer fallbackSanitizer = new SpokenTextSanitizer();
                    String cleaned = fallbackSanitizer.feed(fallback)
                            + fallbackSanitizer.flush();
                    emitSanitized(cleaned, out, cancellationToken, emittedAnyText);
                }
            }
            if (cancellationToken.isCancelled()) {
                out.close();
            } else {
                out.complete();
            }
        } catch (RuntimeException failure) {
            out.close();
        }
    }

    private static void closeStreamUnconditionally(
            AsyncStream.Channel<LlmChunk> out, AtomicBoolean streamEnded) {
        streamEnded.set(true);
        out.close();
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

    /** Tracks one active Ja run along with its sequence number, idempotent cancel, and terminal future. */
    private final class ActiveTurn {
        private final long sequence;
        private final AgentRun<?> run;
        private final CompletableFuture<Void> terminalFuture;
        private final AtomicBoolean cancelRequested = new AtomicBoolean();

        private ActiveTurn(long sequence, AgentRun<?> run, CompletableFuture<Void> terminalFuture) {
            this.sequence = sequence;
            this.run = run;
            this.terminalFuture = terminalFuture;
        }

        private long sequence() {
            return sequence;
        }

        private AgentRun<?> run() {
            return run;
        }

        private CompletableFuture<Void> terminalFuture() {
            return terminalFuture;
        }

        private void requestCancel(String reason) {
            if (cancelRequested.compareAndSet(false, true)) {
                cancelRunAsync(run, reason);
            }
        }
    }
}
