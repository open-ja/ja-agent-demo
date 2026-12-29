/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.voice;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.delete;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.github.kongweiguang.ja.demo.application.DemoProperties;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoOperatorPrincipalResolver;
import io.github.kongweiguang.ja.demo.interfaces.web.GlobalExceptionHandler;
import io.github.kongweiguang.ja.demo.voice.VoiceRoomGateway.OpenRoomRequest;
import io.github.kongweiguang.ja.demo.voice.VoiceRoomGateway.VoiceRoomHandle;
import io.github.kongweiguang.livekit.agents.AgentState;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CopyOnWriteArrayList;
import org.hamcrest.Matchers;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

/**
 * MockMvc tests covering all 6 {@code /api/v1/voice} REST endpoints, {@code Cache-Control: no-store},
 * secret redaction, {@code /interrupt}, {@code /say} ({@code chat} and {@code echo} modes), input
 * validation, unknown session 404, and RFC 7807 {@code application/problem+json} error semantics.
 *
 * @author kongweiguang
 */
class DemoVoiceV1ControllerTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String SECRET_CANARY = "super-secret-livekit-key-999";
    private static final String SPEECH_SECRET_CANARY = "super-secret-speech-key-888";

    private VoiceSessionManager manager;
    private MockMvc mockMvc;
    private List<String> recordedActions;

    @BeforeEach
    void setUp() {
        recordedActions = new CopyOnWriteArrayList<>();
        VoiceProperties props = new VoiceProperties();
        props.setEnabled(true);
        props.getLivekit().setApiKey("devkey");
        props.getLivekit().setApiSecret(SECRET_CANARY);
        props.getSpeech().setApiKey(SPEECH_SECRET_CANARY);

        VoiceHealthProbe probe = new VoiceHealthProbe() {
            @Override
            public ProbeResult probe(VoiceProperties properties) {
                return new ProbeResult(true, true, true, true, true, List.of());
            }
        };
        VoiceRoomGateway gateway = new VoiceRoomGateway() {
            @Override
            public VoiceRoomHandle openSession(OpenRoomRequest request) {
                return new VoiceRoomHandle() {
                    private final CompletableFuture<Void> closed = new CompletableFuture<>();

                    @Override
                    public AgentState agentState() {
                        return AgentState.LISTENING;
                    }

                    @Override
                    public CompletableFuture<Void> closed() {
                        return closed;
                    }

                    @Override
                    public CompletableFuture<Void> interrupt() {
                        recordedActions.add("interrupt");
                        return CompletableFuture.completedFuture(null);
                    }

                    @Override
                    public void say(String text) {
                        recordedActions.add("echo:" + text);
                    }

                    @Override
                    public void generateReply(String text) {
                        recordedActions.add("chat:" + text);
                    }

                    @Override
                    public void close() {
                        closed.complete(null);
                    }
                };
            }

            @Override
            public String effectiveEotMode() {
                return "smart-turn-v3";
            }

            @Override
            public void close() {
                // No-op in MockMvc test double.
            }
        };

        Clock fixedClock = Clock.fixed(Instant.parse("2026-12-29T13:20:00Z"), ZoneOffset.UTC);
        manager = new VoiceSessionManager(
                props,
                new VoiceTokenSigner(fixedClock),
                probe,
                gateway,
                mock(JaVoiceLlmBridge.VoiceRunBackend.class),
                fixedClock);

        DemoProperties demoProps = new DemoProperties();
        DemoVoiceV1Controller controller = new DemoVoiceV1Controller(
                manager, new DemoOperatorPrincipalResolver(demoProps));
        mockMvc = MockMvcBuilders.standaloneSetup(controller)
                .setControllerAdvice(new GlobalExceptionHandler())
                .build();
    }

    @AfterEach
    void tearDown() {
        if (manager != null) {
            manager.close();
        }
    }

    /** Verifies GET /api/v1/voice/status matches Section 4.1 schema and leaks zero secrets. */
    @Test
    void statusEndpointReturnsRedactedDiagnostics() throws Exception {
        MvcResult result = mockMvc.perform(get("/api/v1/voice/status"))
                .andExpect(status().isOk())
                .andExpect(header().string("Cache-Control", Matchers.containsString("no-store")))
                .andExpect(jsonPath("$.enabled").value(true))
                .andExpect(jsonPath("$.ready").value(true))
                .andExpect(jsonPath("$.livekit.configured").value(true))
                .andExpect(jsonPath("$.livekit.reachable").value(true))
                .andExpect(jsonPath("$.livekit.url").value("ws://localhost:7880"))
                .andExpect(jsonPath("$.speech.sttConfigured").value(true))
                .andExpect(jsonPath("$.speech.ttsConfigured").value(true))
                .andExpect(jsonPath("$.speech.sttModel").value("paraformer-streaming"))
                .andExpect(jsonPath("$.speech.ttsModel").value("cosyvoice3-0.5b"))
                .andExpect(jsonPath("$.pipeline.vad").value("silero-v5"))
                .andExpect(jsonPath("$.pipeline.eot").value("smart-turn-v3"))
                .andExpect(jsonPath("$.pipeline.profileId").value("voice-assistant"))
                .andExpect(jsonPath("$.activeSessions").value(0))
                .andExpect(jsonPath("$.maxConcurrentSessions").value(4))
                .andExpect(jsonPath("$.issues").isEmpty())
                .andReturn();

        String body = result.getResponse().getContentAsString();
        assertThat(body).doesNotContain(SECRET_CANARY).doesNotContain(SPEECH_SECRET_CANARY);
    }

    /** Covers full REST lifecycle: create -> get -> interrupt -> say (chat & echo) -> delete. */
    @Test
    void sessionLifecycleEndpointsMatchFrozenContract() throws Exception {
        MvcResult createResult = mockMvc.perform(post("/api/v1/voice/sessions")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{}"))
                .andExpect(status().isCreated())
                .andExpect(header().string("Cache-Control", Matchers.containsString("no-store")))
                .andExpect(jsonPath("$.voiceSessionId").value(Matchers.startsWith("vs_")))
                .andExpect(jsonPath("$.roomName").value(Matchers.startsWith("ja-voice-")))
                .andExpect(jsonPath("$.serverUrl").value("ws://localhost:7880"))
                .andExpect(jsonPath("$.participantToken").isNotEmpty())
                .andExpect(jsonPath("$.agentIdentity").value("ja-voice-agent"))
                .andExpect(jsonPath("$.profileId").value("voice-assistant"))
                .andExpect(jsonPath("$.state").value("CONNECTING"))
                .andReturn();

        String createBody = createResult.getResponse().getContentAsString();
        assertThat(createBody)
                .doesNotContain(SECRET_CANARY)
                .doesNotContain(SPEECH_SECRET_CANARY)
                .doesNotContain("agentToken");
        JsonNode created = JSON.readTree(createBody);
        String voiceSessionId = created.path("voiceSessionId").asText();

        mockMvc.perform(get("/api/v1/voice/sessions/{id}", voiceSessionId))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.voiceSessionId").value(voiceSessionId))
                .andExpect(jsonPath("$.state").value("CONNECTING"))
                .andExpect(jsonPath("$.agentState").value("listening"));

        mockMvc.perform(post("/api/v1/voice/sessions/{id}/interrupt", voiceSessionId))
                .andExpect(status().isAccepted())
                .andExpect(jsonPath("$.voiceSessionId").value(voiceSessionId))
                .andExpect(jsonPath("$.interrupted").value(true));

        mockMvc.perform(post("/api/v1/voice/sessions/{id}/say", voiceSessionId)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"text\":\"今天有什么安排\",\"mode\":\"chat\",\"interrupt\":true}"))
                .andExpect(status().isAccepted())
                .andExpect(jsonPath("$.mode").value("chat"))
                .andExpect(jsonPath("$.accepted").value(true));

        mockMvc.perform(post("/api/v1/voice/sessions/{id}/say", voiceSessionId)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"text\":\"系统测试播报\",\"mode\":\"echo\",\"interrupt\":false}"))
                .andExpect(status().isAccepted())
                .andExpect(jsonPath("$.mode").value("echo"))
                .andExpect(jsonPath("$.accepted").value(true));

        assertThat(recordedActions).containsExactly(
                "interrupt", "interrupt", "chat:今天有什么安排", "echo:系统测试播报");

        mockMvc.perform(delete("/api/v1/voice/sessions/{id}", voiceSessionId))
                .andExpect(status().isNoContent());

        // Idempotent second DELETE still succeeds with 204.
        mockMvc.perform(delete("/api/v1/voice/sessions/{id}", voiceSessionId))
                .andExpect(status().isNoContent());
    }

    /** Verifies blank /say text returns 400 and unknown session returns 404 RFC 7807 ProblemDetail. */
    @Test
    void validationAndMissingSessionReturnRfc7807ProblemDetails() throws Exception {
        MvcResult createResult = mockMvc.perform(post("/api/v1/voice/sessions"))
                .andExpect(status().isCreated())
                .andReturn();
        String voiceSessionId = JSON.readTree(createResult.getResponse().getContentAsString())
                .path("voiceSessionId").asText();

        mockMvc.perform(post("/api/v1/voice/sessions/{id}/say", voiceSessionId)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"text\":\"   \",\"mode\":\"chat\"}"))
                .andExpect(status().isBadRequest())
                .andExpect(content().contentTypeCompatibleWith(MediaType.APPLICATION_PROBLEM_JSON))
                .andExpect(jsonPath("$.status").value(400));

        mockMvc.perform(post("/api/v1/voice/sessions/{id}/say", voiceSessionId)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"text\":\"hello\",\"mode\":\"invalid\"}"))
                .andExpect(status().isBadRequest())
                .andExpect(content().contentTypeCompatibleWith(MediaType.APPLICATION_PROBLEM_JSON))
                .andExpect(jsonPath("$.status").value(400));

        mockMvc.perform(get("/api/v1/voice/sessions/{id}", "vs_unknown_999"))
                .andExpect(status().isNotFound())
                .andExpect(content().contentTypeCompatibleWith(MediaType.APPLICATION_PROBLEM_JSON))
                .andExpect(jsonPath("$.status").value(404))
                .andExpect(jsonPath("$.code").value("A0404"));
    }
}
