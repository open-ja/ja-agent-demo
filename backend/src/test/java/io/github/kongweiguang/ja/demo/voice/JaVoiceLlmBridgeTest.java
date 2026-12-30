/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.voice;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import io.github.kongweiguang.ja.agent.delivery.DefaultWireEventTranslator;
import io.github.kongweiguang.ja.agent.delivery.EventDelivery;
import io.github.kongweiguang.ja.agent.delivery.InMemoryLiveEventChannel;
import io.github.kongweiguang.ja.agent.delivery.wire.AgentEventWireCodec;
import io.github.kongweiguang.ja.agent.event.AgentEvent;
import io.github.kongweiguang.ja.agent.run.AgentResult;
import io.github.kongweiguang.ja.agent.run.AgentRun;
import io.github.kongweiguang.ja.agent.run.RunKey;
import io.github.kongweiguang.ja.agent.run.RunState;
import io.github.kongweiguang.ja.agent.session.SessionKey;
import io.github.kongweiguang.ja.agent.store.CancelResult;
import io.github.kongweiguang.ja.agent.store.memory.InMemoryAgentStore;
import io.github.kongweiguang.ja.agent.tool.AgentTool;
import io.github.kongweiguang.ja.agent.tool.ToolCallContext;
import io.github.kongweiguang.ja.agent.tool.ToolFlags;
import io.github.kongweiguang.ja.agent.tool.ToolResult;
import io.github.kongweiguang.ja.agent.tool.ToolUpdateSink;
import io.github.kongweiguang.ja.agent.tool.search.ToolSearchOptions;
import io.github.kongweiguang.ja.ai.http.OkHttpTransport;
import io.github.kongweiguang.ja.ai.json.JacksonJsonCodec;
import io.github.kongweiguang.ja.ai.json.JsonObject;
import io.github.kongweiguang.ja.ai.model.AssistantMessage;
import io.github.kongweiguang.ja.ai.model.CompletionRequest;
import io.github.kongweiguang.ja.ai.model.ModelCapabilities;
import io.github.kongweiguang.ja.ai.model.ModelRef;
import io.github.kongweiguang.ja.ai.model.StopReason;
import io.github.kongweiguang.ja.ai.model.TextContent;
import io.github.kongweiguang.ja.ai.model.ToolDefinition;
import io.github.kongweiguang.ja.ai.model.ToolResultMessage;
import io.github.kongweiguang.ja.ai.model.Usage;
import io.github.kongweiguang.ja.ai.provider.MockModelProvider;
import io.github.kongweiguang.ja.ai.spi.ModelProvider;
import io.github.kongweiguang.ja.ai.spi.RetryPolicy;
import io.github.kongweiguang.ja.ai.stream.AssistantMessageEvent;
import io.github.kongweiguang.ja.ai.stream.DefaultEventStream;
import io.github.kongweiguang.ja.ai.stream.EventStream;
import io.github.kongweiguang.ja.ai.stream.EventSubscriber;
import io.github.kongweiguang.ja.ai.stream.ModelEventSink;
import io.github.kongweiguang.ja.demo.application.DemoCredentialResolver;
import io.github.kongweiguang.ja.demo.application.DemoOperatorContext;
import io.github.kongweiguang.ja.demo.application.DemoProperties;
import io.github.kongweiguang.ja.demo.application.DemoRuntimeManager;
import io.github.kongweiguang.ja.demo.application.RuntimeConfig;
import io.github.kongweiguang.ja.demo.application.RuntimeConfigUpdate;
import io.github.kongweiguang.ja.demo.infrastructure.AuditMiddleware;
import io.github.kongweiguang.ja.demo.infrastructure.tools.DemoBackendTools;
import io.github.kongweiguang.ja.demo.infrastructure.tools.DemoRefundLedger;
import io.github.kongweiguang.ja.demo.voice.VoiceEventPublisher.VoiceEventPayload;
import io.github.kongweiguang.ja.mcp.McpExtension;
import io.github.kongweiguang.ja.skills.SkillCatalog;
import io.github.kongweiguang.ja.spring.autoconfigure.JaToolBeanScanner;
import io.github.kongweiguang.ja.spring.properties.JaProperties;
import io.github.kongweiguang.livekit.agents.CancellationToken;
import io.github.kongweiguang.livekit.agents.chat.ChatContext;
import io.github.kongweiguang.livekit.agents.chat.ChatItem.ChatMessage;
import io.github.kongweiguang.livekit.agents.model.AsyncStream;
import io.github.kongweiguang.livekit.agents.model.Llm;
import io.github.kongweiguang.livekit.agents.model.Llm.LlmChunk;
import io.github.kongweiguang.livekit.agents.model.Llm.LlmRequest;
import io.github.kongweiguang.livekit.agents.model.SpeculativeLlm;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Optional;
import java.util.concurrent.CancellationException;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Function;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.context.ConfigurableApplicationContext;
import org.springframework.mock.env.MockEnvironment;

/**
 * Offline verification of {@link JaVoiceLlmBridge}: plain {@link Llm} contract, sanitized text
 * streaming, tool event publishing, rapid barge-in without {@code SessionBusyException},
 * non-blocking HITL {@code RunSuspended} handling, runtime hot-swap, and text-session isolation.
 *
 * @author kongweiguang
 */
class JaVoiceLlmBridgeTest {
    private static final DemoOperatorContext OPERATOR = DemoOperatorContext.defaultOperator();

    /** Ensures bridge implements plain Llm only and never SpeculativeLlm. */
    @Test
    void implementsPlainLlmOnlyNeverSpeculativeLlm() {
        JaVoiceLlmBridge.VoiceRunBackend stubBackend = mock(JaVoiceLlmBridge.VoiceRunBackend.class);
        JaVoiceLlmBridge bridge = new JaVoiceLlmBridge(
                stubBackend,
                VoiceSessionManager.voiceSessionKey(OPERATOR, "vs_plain"),
                OPERATOR.identity(),
                VoiceEventPublisher.noop(),
                Duration.ofSeconds(2));

        assertThat(bridge).isInstanceOf(Llm.class);
        assertThat(bridge).isNotInstanceOf(SpeculativeLlm.class);
    }

    /** Streams sanitized text deltas and emits tool.start / tool.end voice events via real Ja runtime. */
    @Test
    void streamsSanitizedTextAndPublishesToolEventsAndIsolatesFromTextSessionList() throws Exception {
        AgentTool timeTool = simpleTool("system_time", "2026-12-29 14:30:00");
        ScriptedProvider provider = new ScriptedProvider(request -> {
            MockModelProvider mock = new MockModelProvider();
            boolean hasToolResult = request.messages().stream()
                    .anyMatch(ToolResultMessage.class::isInstance);
            if (!hasToolResult) {
                mock.enqueueToolCall("call-time-1", "system_time", JsonObject.empty());
            } else {
                mock.enqueueText("**现在时间**是 14 点 30 分。");
            }
            return mock;
        });

        try (RuntimeHarness harness = RuntimeHarness.create(provider, List.of(timeTool))) {
            DemoRuntimeManager manager = harness.manager();
            SessionKey voiceKey = VoiceSessionManager.voiceSessionKey(OPERATOR, "vs_tool_1");
            List<VoiceEventPayload> events = new CopyOnWriteArrayList<>();
            JaVoiceLlmBridge bridge = new JaVoiceLlmBridge(
                    manager, voiceKey, OPERATOR.identity(), events::add);

            ChatContext ctx = ChatContext.empty().withItem(ChatMessage.user("现在几点了？"));
            String reply = collectText(bridge.chat(LlmRequest.of(ctx, CancellationToken.none())));

            assertThat(reply).isEqualTo("现在时间是 14 点 30 分。");
            assertThat(events).extracting(VoiceEventPayload::type)
                    .contains("tool.start", "tool.end");
            assertThat(events).filteredOn(e -> "tool.start".equals(e.type()))
                    .singleElement()
                    .satisfies(e -> {
                        assertThat(e.toolName()).isEqualTo("system_time");
                        assertThat(e.status()).isEqualTo("running");
                        assertThat(e.v()).isEqualTo(1);
                    });
            assertThat(events).filteredOn(e -> "tool.end".equals(e.type()))
                    .singleElement()
                    .satisfies(e -> {
                        assertThat(e.toolName()).isEqualTo("system_time");
                        assertThat(e.status()).isEqualTo("succeeded");
                    });
            // Voice session MUST remain completely invisible to text-chat listSessions(operator).
            assertThat(manager.listSessions(OPERATOR)).isEmpty();
        }
    }

    /** Rapid barge-in cancels turn 1 and lets turn 2 succeed cleanly without SessionBusyException. */
    @Test
    void rapidBargeInCancelsPreviousRunWithoutSessionBusyException() throws Exception {
        ScriptedProvider provider = new ScriptedProvider(request -> {
            String latest = request.messages().isEmpty()
                    ? ""
                    : request.messages().getLast().toString();
            if (latest.contains("slow-first-turn")) {
                return new MockModelProvider()
                        .enqueueDelay(Duration.ofSeconds(4))
                        .enqueueText("永远不该说完的第一轮");
            }
            return new MockModelProvider().enqueueText("好的，已切换到第二个问题。");
        });

        try (RuntimeHarness harness = RuntimeHarness.create(provider, List.of())) {
            DemoRuntimeManager manager = harness.manager();
            SessionKey voiceKey = VoiceSessionManager.voiceSessionKey(OPERATOR, "vs_barge_1");
            JaVoiceLlmBridge bridge = new JaVoiceLlmBridge(
                    manager, voiceKey, OPERATOR.identity(), VoiceEventPublisher.noop());

            CancellationToken.Source turn1Token = CancellationToken.source();
            AsyncStream<LlmChunk> stream1 = bridge.chat(
                    LlmRequest.of(
                            ChatContext.empty().withItem(ChatMessage.user("slow-first-turn")),
                            turn1Token),
                    turn1Token);

            // Give turn 1 a brief moment to start in Ja before barging in.
            Thread.sleep(120L);
            long bargeInStart = System.nanoTime();
            turn1Token.cancel();
            stream1.close();

            // Immediately start turn 2 on the same voice session!
            ChatContext turn2Ctx = ChatContext.empty()
                    .withItem(ChatMessage.user("slow-first-turn"))
                    .withItem(ChatMessage.user("改问第二个问题"));
            String reply2 = collectText(bridge.chat(LlmRequest.of(turn2Ctx, CancellationToken.none())));
            long elapsedMs = Duration.ofNanos(System.nanoTime() - bargeInStart).toMillis();
            assertThat(reply2).isEqualTo("好的，已切换到第二个问题。");
            assertThat(elapsedMs).isLessThan(2_500L);
        }
    }

    /** Never blocks on RunSuspended; emits spoken fallback, voice event, and background cancel. */
    @Test
    void runSuspendedCompletesNonBlockingWithFallbackSpeechAndEvent() {
        SessionKey voiceKey = VoiceSessionManager.voiceSessionKey(OPERATOR, "vs_hitl_1");
        RunKey runKey = RunKey.of(voiceKey, "run-hitl-1");
        DefaultEventStream<AgentEvent, AgentResult<String>> eventStream = new DefaultEventStream<>();
        AtomicBoolean aborted = new AtomicBoolean();
        AtomicBoolean cancelCalled = new AtomicBoolean();

        AgentRun<String> fakeRun = new AgentRun<>() {
            @Override
            public RunKey runKey() {
                return runKey;
            }

            @Override
            public RunState state() {
                return RunState.SUSPENDED;
            }

            @Override
            public EventStream<AgentEvent, AgentResult<String>> events() {
                return eventStream;
            }

            @Override
            public CompletionStage<AgentResult<String>> result() {
                // Intentionally never completes unless aborted/cancelled, catching any blocking join!
                return new CompletableFuture<>();
            }

            @Override
            public void abort(String reason) {
                aborted.set(true);
            }
        };

        JaVoiceLlmBridge.VoiceRunBackend fakeBackend = new JaVoiceLlmBridge.VoiceRunBackend() {
            @Override
            public AgentRun<?> startVoiceRun(SessionKey key, String text, String operationKey) {
                Thread.ofVirtual().start(() -> eventStream.emit(
                        new AgentEvent.RunSuspended(runKey, "batch-1", 0)));
                return fakeRun;
            }

            @Override
            public Optional<CancelResult> cancelVoiceRun(
                    SessionKey key, String runId, String actor, String reason) {
                cancelCalled.set(true);
                return Optional.empty();
            }
        };

        List<VoiceEventPayload> events = new CopyOnWriteArrayList<>();
        JaVoiceLlmBridge bridge = new JaVoiceLlmBridge(
                fakeBackend, voiceKey, OPERATOR.identity(), events::add, Duration.ofSeconds(1));

        String spoken = collectText(bridge.chat(
                LlmRequest.of(
                        ChatContext.empty().withItem(ChatMessage.user("帮我退款")),
                        CancellationToken.none())));

        assertThat(spoken).contains(JaVoiceLlmBridge.HITL_FALLBACK_SPEECH);
        assertThat(events).anySatisfy(e -> {
            assertThat(e.type()).isEqualTo("run.suspended");
            assertThat(e.cue()).isEqualTo("alert");
            assertThat(e.turnId()).isEqualTo("run-hitl-1");
        });

        // Give virtual-thread best-effort cancel a moment to fire.
        long deadline = System.nanoTime() + Duration.ofSeconds(2).toNanos();
        while ((!aborted.get() || !cancelCalled.get()) && System.nanoTime() < deadline) {
            Thread.onSpinWait();
        }
        assertThat(aborted).isTrue();
        assertThat(cancelCalled).isTrue();
    }

    /** Picks up hot-swapped DemoRuntimeManager systemPrompt/config on the very next voice turn. */
    @Test
    void configHotSwapTakesEffectOnNextVoiceTurn() throws Exception {
        AtomicReference<String> observedSystemPrompt = new AtomicReference<>();
        ScriptedProvider provider = new ScriptedProvider(request -> {
            observedSystemPrompt.set(request.systemPrompt());
            return new MockModelProvider().enqueueText("收到。");
        });

        try (RuntimeHarness harness = RuntimeHarness.create(provider, List.of())) {
            DemoRuntimeManager manager = harness.manager();
            SessionKey voiceKey = VoiceSessionManager.voiceSessionKey(OPERATOR, "vs_hotswap_1");
            JaVoiceLlmBridge bridge = new JaVoiceLlmBridge(
                    manager, voiceKey, OPERATOR.identity(), VoiceEventPublisher.noop());

            String reply1 = collectText(bridge.chat(
                    LlmRequest.of(
                            ChatContext.empty().withItem(ChatMessage.user("第一轮")),
                            CancellationToken.none())));
            assertThat(reply1).isEqualTo("收到。");
            String firstPrompt = observedSystemPrompt.get();

            // Wait briefly for turn 1 to settle in store before hot-swapping runtime generation.
            long deadline = System.nanoTime() + Duration.ofSeconds(3).toNanos();
            while (manager.activeRunCount() > 0 && System.nanoTime() < deadline) {
                Thread.sleep(20L);
            }

            String marker = "VOICE-HOTSWAP-MARKER-2026";
            manager.updateConfig(new RuntimeConfigUpdate(
                    RuntimeConfig.DEMO_MODE,
                    null, null, null, null, null,
                    marker,
                    null, null, null, null, null,
                    null, null, null, null, null, null, null, null, null));

            String reply2 = collectText(bridge.chat(
                    LlmRequest.of(
                            ChatContext.empty().withItem(ChatMessage.user("第二轮")),
                            CancellationToken.none())));
            assertThat(reply2).isEqualTo("收到。");
            assertThat(observedSystemPrompt.get())
                    .isNotEqualTo(firstPrompt)
                    .contains(marker);
        }
    }

    /**
     * Regression test for P0 #1: cancelling while {@code out.send(...)} is blocked during final
     * flush after {@code streamEnded} flipped must still close {@code out} so the TTS reader never
     * wedges.
     */
    @Test
    void cancellationDuringBlockedFinalFlushDoesNotWedgeStreamReader() throws Exception {
        SessionKey voiceKey = VoiceSessionManager.voiceSessionKey(OPERATOR, "vs_flush_wedge");
        RunKey runKey = RunKey.of(voiceKey, "run-flush-1");
        DefaultEventStream<AgentEvent, AgentResult<String>> eventStream = new DefaultEventStream<>();
        CompletableFuture<AgentResult<String>> resultFuture = new CompletableFuture<>();
        CountDownLatch flushStarted = new CountDownLatch(1);

        AgentRun<String> fakeRun = new AgentRun<>() {
            @Override
            public RunKey runKey() {
                return runKey;
            }

            @Override
            public RunState state() {
                return RunState.RUNNING;
            }

            @Override
            public EventStream<AgentEvent, AgentResult<String>> events() {
                return eventStream;
            }

            @Override
            public CompletionStage<AgentResult<String>> result() {
                return resultFuture;
            }

            @Override
            public void abort(String reason) {
                resultFuture.complete(null);
            }
        };

        JaVoiceLlmBridge.VoiceRunBackend fakeBackend = new JaVoiceLlmBridge.VoiceRunBackend() {
            @Override
            public AgentRun<?> startVoiceRun(SessionKey key, String text, String operationKey) {
                Thread.ofVirtual().start(() -> {
                    try {
                        // Wait briefly for subscribe(), then fill the 1-slot channel without a reader.
                        Thread.sleep(40L);
                        eventStream.emit(new AgentEvent.MessageDelta(
                                runKey,
                                "msg-1",
                                new AssistantMessageEvent.TextDelta(
                                        0, "第一段文本\n", partialAssistantMessage("第一段文本\n"))));
                        // Buffer a trailing lookahead char ("1") at line start that emits only during flush().
                        eventStream.emit(new AgentEvent.MessageDelta(
                                runKey,
                                "msg-1",
                                new AssistantMessageEvent.TextDelta(
                                        0, "1", partialAssistantMessage("第一段文本\n1"))));
                        flushStarted.countDown();
                        // RunCompleted flips streamEnded=true then blocks in out.send("1", token).
                        @SuppressWarnings("unchecked")
                        AgentResult<String> result = mock(AgentResult.class);
                        eventStream.emit(new AgentEvent.RunCompleted(runKey, result));
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                    }
                });
                return fakeRun;
            }

            @Override
            public Optional<CancelResult> cancelVoiceRun(
                    SessionKey key, String runId, String actor, String reason) {
                return Optional.empty();
            }
        };

        // Capacity=1 makes the second chunk deterministically block inside out.send() during flush.
        JaVoiceLlmBridge bridge = new JaVoiceLlmBridge(
                fakeBackend, voiceKey, OPERATOR.identity(), VoiceEventPublisher.noop(),
                Duration.ofSeconds(1), 1);

        CancellationToken.Source cancelSource = CancellationToken.source();
        AsyncStream<LlmChunk> stream = bridge.chat(
                LlmRequest.of(ChatContext.empty().withItem(ChatMessage.user("测试")), cancelSource),
                cancelSource);

        assertThat(flushStarted.await(2, TimeUnit.SECONDS)).isTrue();
        // Allow RunCompleted handler to flip streamEnded and block on out.send().
        Thread.sleep(60L);

        // Barge-in cancels while streamEnded is ALREADY true and flush is blocked on out.send().
        cancelSource.cancel();

        CompletableFuture<String> drainFuture =
                CompletableFuture.supplyAsync(() -> collectTextAllowingAbort(stream));
        String drained = drainFuture.get(2, TimeUnit.SECONDS);
        assertThat(drained).isNotNull();
    }

    /**
     * Regression test for P0 #5: if {@code run.events().subscribe(...)} throws, the bridge must
     * cancel the run, clear {@code activeTurnRef}, complete the turn future, and close {@code out}.
     */
    @Test
    void subscribeFailureCleansUpActiveTurnAndClosesStream() throws Exception {
        SessionKey voiceKey = VoiceSessionManager.voiceSessionKey(OPERATOR, "vs_sub_fail");
        RunKey failedRunKey = RunKey.of(voiceKey, "run-sub-fail");
        RunKey okRunKey = RunKey.of(voiceKey, "run-sub-ok");
        AtomicBoolean aborted = new AtomicBoolean();
        AtomicBoolean cancelledInStore = new AtomicBoolean();
        AtomicInteger callIndex = new AtomicInteger();

        @SuppressWarnings("unchecked")
        EventStream<AgentEvent, AgentResult<String>> throwingStream = mock(EventStream.class);
        when(throwingStream.subscribe(org.mockito.ArgumentMatchers.any(EventSubscriber.class)))
                .thenThrow(new IllegalStateException("Simulated subscribe failure"));

        AgentRun<String> brokenRun = new AgentRun<>() {
            @Override
            public RunKey runKey() {
                return failedRunKey;
            }

            @Override
            public RunState state() {
                return RunState.RUNNING;
            }

            @Override
            public EventStream<AgentEvent, AgentResult<String>> events() {
                return throwingStream;
            }

            @Override
            public CompletionStage<AgentResult<String>> result() {
                return new CompletableFuture<>(); // Never completes on its own
            }

            @Override
            public void abort(String reason) {
                aborted.set(true);
            }
        };

        DefaultEventStream<AgentEvent, AgentResult<String>> okEventStream = new DefaultEventStream<>();
        CompletableFuture<AgentResult<String>> okResult = new CompletableFuture<>();
        AgentRun<String> okRun = new AgentRun<>() {
            @Override
            public RunKey runKey() {
                return okRunKey;
            }

            @Override
            public RunState state() {
                return RunState.RUNNING;
            }

            @Override
            public EventStream<AgentEvent, AgentResult<String>> events() {
                return okEventStream;
            }

            @Override
            public CompletionStage<AgentResult<String>> result() {
                return okResult;
            }

            @Override
            public void abort(String reason) {
                okResult.complete(null);
            }
        };

        JaVoiceLlmBridge.VoiceRunBackend backend = new JaVoiceLlmBridge.VoiceRunBackend() {
            @Override
            public AgentRun<?> startVoiceRun(SessionKey key, String text, String operationKey) {
                if (callIndex.getAndIncrement() == 0) {
                    return brokenRun;
                }
                Thread.ofVirtual().start(() -> {
                    try {
                        Thread.sleep(20L);
                        okEventStream.emit(new AgentEvent.MessageDelta(
                                okRunKey,
                                "msg-ok",
                                new AssistantMessageEvent.TextDelta(
                                        0, "恢复正常", partialAssistantMessage("恢复正常"))));
                        okEventStream.complete(null);
                        okResult.complete(null);
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                    }
                });
                return okRun;
            }

            @Override
            public Optional<CancelResult> cancelVoiceRun(
                    SessionKey key, String runId, String actor, String reason) {
                if ("run-sub-fail".equals(runId) && "subscribe-failed".equals(reason)) {
                    cancelledInStore.set(true);
                }
                return Optional.empty();
            }
        };

        // Use a long drain timeout so if activeTurnRef/terminalFuture leaked, turn 2 would stall.
        JaVoiceLlmBridge bridge = new JaVoiceLlmBridge(
                backend, voiceKey, OPERATOR.identity(), VoiceEventPublisher.noop(),
                Duration.ofSeconds(10));

        String first = CompletableFuture.supplyAsync(() -> collectTextAllowingAbort(bridge.chat(
                LlmRequest.of(ChatContext.empty().withItem(ChatMessage.user("失败轮")), CancellationToken.none()))))
                .get(2, TimeUnit.SECONDS);
        assertThat(first).isEmpty();

        long deadline = System.nanoTime() + Duration.ofSeconds(2).toNanos();
        while ((!aborted.get() || !cancelledInStore.get()) && System.nanoTime() < deadline) {
            Thread.sleep(10L);
        }
        assertThat(aborted).isTrue();
        assertThat(cancelledInStore).isTrue();

        long startNanos = System.nanoTime();
        String second = CompletableFuture.supplyAsync(() -> collectText(bridge.chat(
                LlmRequest.of(ChatContext.empty().withItem(ChatMessage.user("恢复轮")), CancellationToken.none()))))
                .get(2, TimeUnit.SECONDS);
        long elapsedMs = Duration.ofNanos(System.nanoTime() - startNanos).toMillis();
        assertThat(second).isEqualTo("恢复正常");
        assertThat(elapsedMs).isLessThan(1_500L);
    }

    /**
     * Regression test for P0 #5: concurrent {@code chat()} calls on the same bridge instance must
     * serialize turn admission so {@code startVoiceRun} never overlaps and an older turn can never
     * supersede a newer turn.
     */
    @Test
    void concurrentTurnAdmissionsAreStrictlySerializedAndLatestTurnWins() throws Exception {
        SessionKey voiceKey = VoiceSessionManager.voiceSessionKey(OPERATOR, "vs_serial_1");
        AtomicInteger concurrentAdmissions = new AtomicInteger();
        AtomicInteger maxConcurrentAdmissions = new AtomicInteger();
        AtomicInteger runSeq = new AtomicInteger();

        JaVoiceLlmBridge.VoiceRunBackend backend = new JaVoiceLlmBridge.VoiceRunBackend() {
            @Override
            public AgentRun<?> startVoiceRun(SessionKey key, String text, String operationKey) {
                int inFlight = concurrentAdmissions.incrementAndGet();
                maxConcurrentAdmissions.accumulateAndGet(inFlight, Math::max);
                try {
                    Thread.sleep(50L);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                } finally {
                    concurrentAdmissions.decrementAndGet();
                }

                RunKey runKey = RunKey.of(key, "run-" + runSeq.incrementAndGet());
                DefaultEventStream<AgentEvent, AgentResult<String>> eventStream = new DefaultEventStream<>();
                CompletableFuture<AgentResult<String>> resultFuture = new CompletableFuture<>();
                AgentRun<String> run = new AgentRun<>() {
                    @Override
                    public RunKey runKey() {
                        return runKey;
                    }

                    @Override
                    public RunState state() {
                        return RunState.RUNNING;
                    }

                    @Override
                    public EventStream<AgentEvent, AgentResult<String>> events() {
                        return eventStream;
                    }

                    @Override
                    public CompletionStage<AgentResult<String>> result() {
                        return resultFuture;
                    }

                    @Override
                    public void abort(String reason) {
                        resultFuture.complete(null);
                        eventStream.complete(null);
                    }
                };
                Thread.ofVirtual().start(() -> {
                    try {
                        Thread.sleep(30L);
                        eventStream.emit(new AgentEvent.MessageDelta(
                                runKey,
                                "msg-" + runKey.runId(),
                                new AssistantMessageEvent.TextDelta(
                                        0, "reply:" + text, partialAssistantMessage("reply:" + text))));
                        eventStream.complete(null);
                        resultFuture.complete(null);
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                    }
                });
                return run;
            }

            @Override
            public Optional<CancelResult> cancelVoiceRun(
                    SessionKey key, String runId, String actor, String reason) {
                return Optional.empty();
            }
        };

        JaVoiceLlmBridge bridge = new JaVoiceLlmBridge(
                backend, voiceKey, OPERATOR.identity(), VoiceEventPublisher.noop(),
                Duration.ofSeconds(2));

        AsyncStream<LlmChunk> stream1 = bridge.chat(
                LlmRequest.of(ChatContext.empty().withItem(ChatMessage.user("turn-1")), CancellationToken.none()));
        AsyncStream<LlmChunk> stream2 = bridge.chat(
                LlmRequest.of(ChatContext.empty().withItem(ChatMessage.user("turn-2")), CancellationToken.none()));
        AsyncStream<LlmChunk> stream3 = bridge.chat(
                LlmRequest.of(ChatContext.empty().withItem(ChatMessage.user("turn-3")), CancellationToken.none()));

        CompletableFuture<String> f1 = CompletableFuture.supplyAsync(() -> collectTextAllowingAbort(stream1));
        CompletableFuture<String> f2 = CompletableFuture.supplyAsync(() -> collectTextAllowingAbort(stream2));
        CompletableFuture<String> f3 = CompletableFuture.supplyAsync(() -> collectText(stream3));

        CompletableFuture.allOf(f1, f2, f3).get(3, TimeUnit.SECONDS);
        assertThat(maxConcurrentAdmissions.get()).isEqualTo(1);
        assertThat(f3.get()).isEqualTo("reply:turn-3");
    }

    private static AssistantMessage partialAssistantMessage(String text) {
        return new AssistantMessage(
                List.of(new TextContent(text, null)),
                "mock",
                "mock",
                "mock-model",
                null,
                Usage.ZERO,
                StopReason.STOP,
                null,
                Instant.EPOCH,
                Duration.ZERO);
    }

    private static String collectTextAllowingAbort(AsyncStream<LlmChunk> stream) {
        StringBuilder sb = new StringBuilder();
        try (stream) {
            for (LlmChunk chunk : stream) {
                sb.append(chunk.text());
            }
        } catch (CancellationException ignored) {
            // Expected when AsyncChannel.close() aborts a cancelled or superseded stream.
        }
        return sb.toString();
    }

    private static String collectText(AsyncStream<LlmChunk> stream) {
        StringBuilder sb = new StringBuilder();
        try (stream) {
            for (LlmChunk chunk : stream) {
                sb.append(chunk.text());
            }
        }
        return sb.toString();
    }

    private static AgentTool simpleTool(String name, String output) {
        return new AgentTool() {
            @Override
            public ToolDefinition definition() {
                return new ToolDefinition(name, "test tool", JsonObject.empty());
            }

            @Override
            public ToolFlags flags() {
                return ToolFlags.builder().readOnly(true).concurrencySafe(true).build();
            }

            @Override
            public CompletionStage<ToolResult> execute(
                    ToolCallContext context,
                    JsonObject arguments,
                    io.github.kongweiguang.ja.ai.stream.CancellationToken cancellationToken,
                    ToolUpdateSink updateSink) {
                return CompletableFuture.completedFuture(ToolResult.text(output));
            }
        };
    }

    private static final class ScriptedProvider implements ModelProvider {
        private final Function<CompletionRequest, MockModelProvider> factory;

        private ScriptedProvider(Function<CompletionRequest, MockModelProvider> factory) {
            this.factory = factory;
        }

        @Override
        public String api() {
            return RuntimeConfig.DEMO_API;
        }

        @Override
        public ModelCapabilities capabilities(ModelRef model) {
            return model.capabilities();
        }

        @Override
        public EventStream<io.github.kongweiguang.ja.ai.stream.AssistantMessageEvent,
                io.github.kongweiguang.ja.ai.model.AssistantMessage> stream(
                CompletionRequest request,
                io.github.kongweiguang.ja.ai.stream.CancellationToken cancellationToken,
                ModelEventSink sink) {
            CompletionRequest rewritten = CompletionRequest.Builder.from(request)
                    .model(ModelRef.mock("voice-test-model"))
                    .build();
            return factory.apply(request).stream(rewritten, cancellationToken, sink);
        }
    }

    private record RuntimeHarness(
            DemoRuntimeManager manager,
            EventDelivery delivery,
            McpExtension mcpExtension) implements AutoCloseable {
        static RuntimeHarness create(ModelProvider provider, List<AgentTool> tools) {
            InMemoryAgentStore store = new InMemoryAgentStore();
            InMemoryLiveEventChannel channel = new InMemoryLiveEventChannel();
            EventDelivery delivery = new EventDelivery(
                    store, channel, new DefaultWireEventTranslator(new AgentEventWireCodec(new JacksonJsonCodec())));
            DemoProperties demoProperties = new DemoProperties();
            demoProperties.setMode(RuntimeConfig.DEMO_MODE);
            demoProperties.setReadLocalPiAuth(false);
            JaProperties jaProperties = new JaProperties();
            jaProperties.getGuardrail().setEnabled(false);
            DemoCredentialResolver credentials =
                    new DemoCredentialResolver(demoProperties, new MockEnvironment());
            ConfigurableApplicationContext context = mock(ConfigurableApplicationContext.class);
            when(context.getEnvironment()).thenReturn(new MockEnvironment());
            when(context.getBeanDefinitionNames()).thenReturn(new String[0]);
            DemoRefundLedger ledger = new DemoRefundLedger();
            DemoBackendTools backendTools = new DemoBackendTools(null, ledger);
            McpExtension mcp = new McpExtension(List.of());
            DemoRuntimeManager manager = new DemoRuntimeManager(
                    store,
                    channel,
                    delivery,
                    new OkHttpTransport(),
                    RetryPolicy.none(),
                    providerOf(List.of(provider)),
                    credentials,
                    jaProperties,
                    demoProperties,
                    new JaToolBeanScanner(),
                    context,
                    providerOf(tools),
                    providerOf(List.of()),
                    providerOf(List.of()),
                    providerOf(List.of()),
                    providerOf(List.of()),
                    new SkillCatalog(List.of()),
                    mcp,
                    backendTools,
                    ledger,
                    new AuditMiddleware(new SimpleMeterRegistry()),
                    providerOf(List.of()),
                    providerOf(List.of()),
                    null,
                    ToolSearchOptions.disabled());
            return new RuntimeHarness(manager, delivery, mcp);
        }

        @Override
        public void close() {
            manager.close();
            delivery.close();
            mcpExtension.close();
        }

        @SuppressWarnings("unchecked")
        private static <T> ObjectProvider<T> providerOf(List<T> items) {
            ObjectProvider<T> provider = mock(ObjectProvider.class);
            when(provider.orderedStream()).thenAnswer(inv -> items.stream());
            when(provider.stream()).thenAnswer(inv -> items.stream());
            when(provider.getIfAvailable()).thenAnswer(inv -> items.isEmpty() ? null : items.getFirst());
            return provider;
        }
    }
}
