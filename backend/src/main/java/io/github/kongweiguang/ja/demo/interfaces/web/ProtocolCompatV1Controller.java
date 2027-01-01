/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.interfaces.web;

import io.github.kongweiguang.ja.agent.delivery.DeliveryCursor;
import io.github.kongweiguang.ja.agent.run.AgentResult;
import io.github.kongweiguang.ja.agent.run.AgentRun;
import io.github.kongweiguang.ja.agent.run.RunRequest;
import io.github.kongweiguang.ja.agent.session.SessionKey;
import io.github.kongweiguang.ja.ai.error.JaErrorCode;
import io.github.kongweiguang.ja.ai.error.JaException;
import io.github.kongweiguang.ja.ai.json.JacksonJsonCodec;
import io.github.kongweiguang.ja.ai.json.JsonCodec;
import io.github.kongweiguang.ja.demo.application.DemoOperatorContext;
import io.github.kongweiguang.ja.demo.application.DemoRuntimeManager;
import io.github.kongweiguang.ja.protocol.ProtocolAdapter;
import io.github.kongweiguang.ja.protocol.ProtocolAdapterRegistry;
import io.github.kongweiguang.ja.protocol.ProtocolErrorPayload;
import io.github.kongweiguang.ja.protocol.ProtocolMediaPolicy;
import io.github.kongweiguang.ja.protocol.ProtocolResponseOptions;
import io.github.kongweiguang.ja.protocol.ProtocolStreamOptions;
import io.github.kongweiguang.ja.protocol.agui.AgUiProtocolAdapter;
import io.github.kongweiguang.ja.protocol.agui.AgUiRequestConverter;
import io.github.kongweiguang.ja.protocol.agui.AgUiRunInput;
import io.github.kongweiguang.ja.protocol.aisdk.AiSdkChatRequest;
import io.github.kongweiguang.ja.protocol.aisdk.AiSdkProtocolAdapter;
import io.github.kongweiguang.ja.protocol.aisdk.AiSdkRequestConverter;
import io.github.kongweiguang.ja.protocol.anthropic.AnthropicMessagesProtocolAdapter;
import io.github.kongweiguang.ja.protocol.anthropic.AnthropicMessagesRequest;
import io.github.kongweiguang.ja.protocol.anthropic.AnthropicMessagesRequestConverter;
import io.github.kongweiguang.ja.protocol.gemini.GeminiGenerateRequest;
import io.github.kongweiguang.ja.protocol.gemini.GeminiGenerateRequestConverter;
import io.github.kongweiguang.ja.protocol.gemini.GeminiProtocolAdapter;
import io.github.kongweiguang.ja.protocol.openai.OpenAiChatProtocolAdapter;
import io.github.kongweiguang.ja.protocol.openai.OpenAiChatRequest;
import io.github.kongweiguang.ja.protocol.openai.OpenAiChatRequestConverter;
import io.github.kongweiguang.ja.spring.web.ProtocolSseBridge;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.Objects;
import java.util.UUID;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.function.Supplier;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

/**
 * Protocol-compatibility REST gateway exposing Ja runs over all five {@code ja-protocol} wire
 * adapters (OpenAI Chat Completions, Anthropic Messages, Google Gemini, AG-UI 1.0, and Vercel AI
 * SDK UI Message Stream v1).
 *
 * <p>All inbound payloads are parsed and validated synchronously before creating a run or
 * committing an {@link SseEmitter}, so malformed JSON or policy violations always return standard
 * HTTP 4xx/5xx responses formatted by each adapter's {@link ProtocolAdapter#encodeError(Throwable)}.
 * Compat sessions are partitioned under {@code userId + ":compat"} so gateway calls never clutter
 * main Studio user sessions.
 *
 * @author kongweiguang
 */
@RestController
@RequestMapping("/api/v1/compat")
@ConditionalOnProperty(prefix = "ja.agent.protocol", name = "enabled", havingValue = "true", matchIfMissing = true)
public class ProtocolCompatV1Controller {
    private static final Logger LOGGER = LoggerFactory.getLogger(ProtocolCompatV1Controller.class);
    private static final JsonCodec SHARED_CODEC = JacksonJsonCodec.shared();
    private static final Duration SSE_TIMEOUT = Duration.ofMinutes(10);
    private static final Duration NON_STREAMING_TIMEOUT = Duration.ofMinutes(3);
    private static final String SESSION_ID_HEADER = "X-Ja-Session-Id";
    private static final int MAX_SESSION_ID_LENGTH = 128;

    private final DemoRuntimeManager manager;
    private final ProtocolSseBridge protocolSseBridge;
    private final ProtocolAdapterRegistry protocolRegistry;
    private final ProtocolStreamOptions defaultStreamOptions;
    private final ProtocolResponseOptions defaultResponseOptions;
    private final DemoOperatorPrincipalResolver principalResolver;
    private final JsonCodec codec;
    private final OpenAiChatRequestConverter openAiConverter;
    private final AnthropicMessagesRequestConverter anthropicConverter;
    private final GeminiGenerateRequestConverter geminiConverter;
    private final AgUiRequestConverter agUiConverter;
    private final AiSdkRequestConverter aiSdkConverter;

    /** Creates the protocol gateway controller around starter-managed protocol beans. */
    public ProtocolCompatV1Controller(
            DemoRuntimeManager manager,
            ProtocolSseBridge protocolSseBridge,
            ProtocolAdapterRegistry protocolRegistry,
            ProtocolMediaPolicy mediaPolicy,
            ProtocolStreamOptions defaultStreamOptions,
            ProtocolResponseOptions defaultResponseOptions,
            DemoOperatorPrincipalResolver principalResolver) {
        this.manager = Objects.requireNonNull(manager, "manager");
        this.protocolSseBridge = Objects.requireNonNull(protocolSseBridge, "protocolSseBridge");
        this.protocolRegistry = Objects.requireNonNull(protocolRegistry, "protocolRegistry");
        ProtocolMediaPolicy effectiveMediaPolicy =
                mediaPolicy == null ? ProtocolMediaPolicy.defaults() : mediaPolicy;
        this.defaultStreamOptions = defaultStreamOptions == null
                ? ProtocolStreamOptions.defaults()
                : defaultStreamOptions;
        this.defaultResponseOptions = defaultResponseOptions == null
                ? ProtocolResponseOptions.defaults()
                : defaultResponseOptions;
        this.principalResolver = Objects.requireNonNull(principalResolver, "principalResolver");
        this.codec = SHARED_CODEC;
        this.openAiConverter = new OpenAiChatRequestConverter(codec, effectiveMediaPolicy);
        this.anthropicConverter = new AnthropicMessagesRequestConverter(codec, effectiveMediaPolicy);
        this.geminiConverter = new GeminiGenerateRequestConverter(codec, effectiveMediaPolicy);
        this.agUiConverter = new AgUiRequestConverter(codec, effectiveMediaPolicy);
        this.aiSdkConverter = new AiSdkRequestConverter(codec, effectiveMediaPolicy);
    }

    /**
     * Handles OpenAI {@code /v1/chat/completions} compatible requests (both {@code stream: true} SSE
     * and {@code stream: false} JSON).
     */
    @PostMapping("/openai/chat/completions")
    public Object openAiChatCompletions(
            @RequestBody(required = false) String rawJson,
            @RequestParam(value = "sessionId", required = false) String sessionId,
            HttpServletRequest servletRequest,
            HttpServletResponse servletResponse) throws IOException {
        ProtocolAdapter adapter = protocolRegistry.require(OpenAiChatProtocolAdapter.PROTOCOL_ID);
        try {
            String body = requireBody(rawJson);
            OpenAiChatRequest parsed = parseClientPayload(() -> openAiConverter.parse(body));
            RunRequest<String> runRequest = parseClientPayload(() -> openAiConverter.toRunRequest(parsed));
            SessionKey sessionKey = resolveCompatSessionKey(
                    servletRequest, OpenAiChatProtocolAdapter.PROTOCOL_ID, sessionId, null);
            String modelId = resolveModelId(parsed.model());
            if (parsed.stream()) {
                ProtocolStreamOptions streamOpts = defaultStreamOptions.toBuilder()
                        .modelId(modelId)
                        .includeUsage(parsed.includeUsage())
                        .build();
                return streamResponse(sessionKey, runRequest, adapter, streamOpts);
            }
            ProtocolResponseOptions responseOpts = defaultResponseOptions.toBuilder()
                    .modelId(modelId)
                    .build();
            return nonStreamingResponse(sessionKey, runRequest, adapter, responseOpts, servletResponse);
        } catch (Exception error) {
            return writeProtocolError(adapter, error, servletResponse);
        }
    }

    /**
     * Handles Anthropic Messages API ({@code /v1/messages}) compatible requests for both named-event
     * SSE streaming and synchronous JSON responses.
     */
    @PostMapping("/anthropic/messages")
    public Object anthropicMessages(
            @RequestBody(required = false) String rawJson,
            @RequestParam(value = "sessionId", required = false) String sessionId,
            HttpServletRequest servletRequest,
            HttpServletResponse servletResponse) throws IOException {
        ProtocolAdapter adapter = protocolRegistry.require(AnthropicMessagesProtocolAdapter.PROTOCOL_ID);
        try {
            String body = requireBody(rawJson);
            AnthropicMessagesRequest parsed = parseClientPayload(() -> anthropicConverter.parse(body));
            RunRequest<String> runRequest = parseClientPayload(() -> anthropicConverter.toRunRequest(parsed));
            SessionKey sessionKey = resolveCompatSessionKey(
                    servletRequest, AnthropicMessagesProtocolAdapter.PROTOCOL_ID, sessionId, null);
            String modelId = resolveModelId(parsed.model());
            if (parsed.stream()) {
                ProtocolStreamOptions streamOpts = defaultStreamOptions.toBuilder()
                        .modelId(modelId)
                        .build();
                return streamResponse(sessionKey, runRequest, adapter, streamOpts);
            }
            ProtocolResponseOptions responseOpts = defaultResponseOptions.toBuilder()
                    .modelId(modelId)
                    .build();
            return nonStreamingResponse(sessionKey, runRequest, adapter, responseOpts, servletResponse);
        } catch (Exception error) {
            return writeProtocolError(adapter, error, servletResponse);
        }
    }

    /**
     * Handles Google Gemini {@code generateContent} (default JSON) and
     * {@code streamGenerateContent?alt=sse} (SSE streaming) compatible requests.
     */
    @PostMapping("/gemini/generate")
    public Object geminiGenerate(
            @RequestBody(required = false) String rawJson,
            @RequestParam(value = "alt", required = false) String alt,
            @RequestParam(value = "model", required = false) String model,
            @RequestParam(value = "sessionId", required = false) String sessionId,
            HttpServletRequest servletRequest,
            HttpServletResponse servletResponse) throws IOException {
        ProtocolAdapter adapter = protocolRegistry.require(GeminiProtocolAdapter.PROTOCOL_ID);
        try {
            String body = requireBody(rawJson);
            GeminiGenerateRequest parsed = parseClientPayload(() -> geminiConverter.parse(body));
            RunRequest<String> runRequest = parseClientPayload(() -> geminiConverter.toRunRequest(parsed));
            SessionKey sessionKey = resolveCompatSessionKey(
                    servletRequest, GeminiProtocolAdapter.PROTOCOL_ID, sessionId, null);
            String modelId = resolveModelId(model);
            if ("sse".equalsIgnoreCase(alt)) {
                ProtocolStreamOptions streamOpts = defaultStreamOptions.toBuilder()
                        .modelId(modelId)
                        .build();
                return streamResponse(sessionKey, runRequest, adapter, streamOpts);
            }
            ProtocolResponseOptions responseOpts = defaultResponseOptions.toBuilder()
                    .modelId(modelId)
                    .build();
            return nonStreamingResponse(sessionKey, runRequest, adapter, responseOpts, servletResponse);
        } catch (Exception error) {
            return writeProtocolError(adapter, error, servletResponse);
        }
    }

    /**
     * Handles AG-UI 1.0 {@code RunAgentInput} requests, always streaming typed AG-UI SSE events.
     */
    @PostMapping("/agui/run")
    public Object agUiRun(
            @RequestBody(required = false) String rawJson,
            @RequestParam(value = "sessionId", required = false) String sessionId,
            HttpServletRequest servletRequest,
            HttpServletResponse servletResponse) throws IOException {
        ProtocolAdapter adapter = protocolRegistry.require(AgUiProtocolAdapter.PROTOCOL_ID);
        try {
            String body = requireBody(rawJson);
            AgUiRunInput parsed = parseClientPayload(() -> agUiConverter.parse(body));
            RunRequest<String> runRequest = parseClientPayload(() -> agUiConverter.toRunRequest(parsed));
            SessionKey sessionKey = resolveCompatSessionKey(
                    servletRequest, AgUiProtocolAdapter.PROTOCOL_ID, sessionId, parsed.threadId());
            ProtocolStreamOptions streamOpts = defaultStreamOptions.toBuilder()
                    .modelId(resolveModelId(null))
                    .build();
            return streamResponse(sessionKey, runRequest, adapter, streamOpts);
        } catch (Exception error) {
            return writeProtocolError(adapter, error, servletResponse);
        }
    }

    /**
     * Handles Vercel AI SDK v5+/v6 {@code useChat} requests, streaming with
     * {@code x-vercel-ai-ui-message-stream: v1} by default or returning JSON when
     * {@code ?stream=false} is specified.
     */
    @PostMapping("/aisdk/chat")
    public Object aiSdkChat(
            @RequestBody(required = false) String rawJson,
            @RequestParam(value = "stream", required = false, defaultValue = "true") boolean stream,
            @RequestParam(value = "sessionId", required = false) String sessionId,
            HttpServletRequest servletRequest,
            HttpServletResponse servletResponse) throws IOException {
        ProtocolAdapter adapter = protocolRegistry.require(AiSdkProtocolAdapter.PROTOCOL_ID);
        try {
            String body = requireBody(rawJson);
            AiSdkChatRequest parsed = parseClientPayload(() -> aiSdkConverter.parse(body));
            RunRequest<String> runRequest = parseClientPayload(() -> aiSdkConverter.toRunRequest(parsed));
            SessionKey sessionKey = resolveCompatSessionKey(
                    servletRequest, AiSdkProtocolAdapter.PROTOCOL_ID, sessionId, parsed.id());
            String modelId = resolveModelId(null);
            if (stream) {
                ProtocolStreamOptions streamOpts = defaultStreamOptions.toBuilder()
                        .modelId(modelId)
                        .build();
                return streamResponse(sessionKey, runRequest, adapter, streamOpts);
            }
            ProtocolResponseOptions responseOpts = defaultResponseOptions.toBuilder()
                    .modelId(modelId)
                    .build();
            return nonStreamingResponse(sessionKey, runRequest, adapter, responseOpts, servletResponse);
        } catch (Exception error) {
            return writeProtocolError(adapter, error, servletResponse);
        }
    }

    /** Starts the compat run and returns a {@link ResponseEntity} carrying protocol SSE headers. */
    private ResponseEntity<SseEmitter> streamResponse(
            SessionKey sessionKey,
            RunRequest<String> runRequest,
            ProtocolAdapter adapter,
            ProtocolStreamOptions streamOptions) {
        AgentRun<String> run = manager.startCompatRun(sessionKey, runRequest, adapter.protocolId());
        SseEmitter emitter = protocolSseBridge.bridge(
                run.runKey(), DeliveryCursor.START, SSE_TIMEOUT, adapter, streamOptions);
        HttpHeaders headers = protocolSseBridge.responseHeaders(adapter, true);
        return ResponseEntity.ok().headers(headers).body(emitter);
    }

    /**
     * Starts the compat run, awaits terminal completion, and writes the encoded JSON response.
     *
     * <p>Non-completed results are passed directly to {@link ProtocolAdapter#encodeResponse} so
     * {@code ProtocolJournalSupport.requireCompletedResult} surfaces the exact typed
     * {@link JaException} ({@code RUN_OUTCOME_UNKNOWN} -> 409, {@code CANCELLED}, or the run's
     * failure) for the caller's {@link #writeProtocolError} handler. Writing directly avoids Spring
     * content-negotiation 406 rejections if a caller sends an SSE {@code Accept} header to a
     * non-streaming invocation.
     */
    private Object nonStreamingResponse(
            SessionKey sessionKey,
            RunRequest<String> runRequest,
            ProtocolAdapter adapter,
            ProtocolResponseOptions responseOptions,
            HttpServletResponse servletResponse) throws IOException {
        AgentRun<String> run = manager.startCompatRun(sessionKey, runRequest, adapter.protocolId());
        AgentResult<String> result = awaitResult(run);
        String json = adapter.encodeResponse(result, responseOptions);
        HttpHeaders headers = protocolSseBridge.responseHeaders(adapter, false);
        headers.forEach((name, values) -> {
            if (!HttpHeaders.CONTENT_TYPE.equalsIgnoreCase(name)) {
                for (String value : values) {
                    servletResponse.addHeader(name, value);
                }
            }
        });
        servletResponse.setStatus(HttpServletResponse.SC_OK);
        servletResponse.setCharacterEncoding(StandardCharsets.UTF_8.name());
        servletResponse.setContentType(adapter.contentType(false));
        servletResponse.getOutputStream().write(json.getBytes(StandardCharsets.UTF_8));
        servletResponse.flushBuffer();
        return null;
    }

    /**
     * Writes a protocol-formatted JSON error directly to {@link HttpServletResponse} before any
     * SSE stream commits, avoiding Spring 406 negotiation conflicts when clients send
     * {@code Accept: text/event-stream}.
     *
     * <p>Spring {@link ResponseStatusException} (such as 401/403 from trusted-proxy principal
     * resolution) is translated into the matching {@link JaException} before calling
     * {@link ProtocolErrorPayload#from(Throwable)} and {@link ProtocolAdapter#encodeError(Throwable)}
     * so both HTTP status and protocol error body stay consistent.
     */
    private Object writeProtocolError(
            ProtocolAdapter adapter,
            Throwable error,
            HttpServletResponse servletResponse) throws IOException {
        Throwable normalized = translateError(unwrap(error));
        ProtocolErrorPayload payload = ProtocolErrorPayload.from(normalized);
        String body = adapter.encodeError(normalized);
        servletResponse.setStatus(payload.httpStatus());
        servletResponse.setCharacterEncoding(StandardCharsets.UTF_8.name());
        servletResponse.setContentType(MediaType.APPLICATION_JSON_VALUE);
        servletResponse.getOutputStream().write(body.getBytes(StandardCharsets.UTF_8));
        servletResponse.flushBuffer();
        return null;
    }

    /**
     * Translates Spring web status exceptions into typed {@link JaException} instances so protocol
     * adapters emit accurate 401/403/4xx status codes instead of falling back to HTTP 500.
     */
    private static Throwable translateError(Throwable error) {
        if (error instanceof ResponseStatusException rse) {
            int status = rse.getStatusCode().value();
            String message = firstNonBlank(rse.getReason(), rse.getMessage(), "HTTP " + status);
            if (status == HttpServletResponse.SC_UNAUTHORIZED) {
                return JaException.unauthorized(message);
            }
            if (status == HttpServletResponse.SC_FORBIDDEN) {
                return JaException.executionRejected(message);
            }
            if (status >= 400 && status < 500) {
                return JaException.clientError(message, status);
            }
            return JaException.internalError(message, rse);
        }
        return error;
    }

    /**
     * Waits up to {@link #NON_STREAMING_TIMEOUT} for a compat run to reach a terminal outcome,
     * aborting the background run on timeout or interruption so active runs never leak.
     */
    private static AgentResult<String> awaitResult(AgentRun<String> run) {
        try {
            return run.result().toCompletableFuture()
                    .get(NON_STREAMING_TIMEOUT.toMillis(), TimeUnit.MILLISECONDS);
        } catch (InterruptedException error) {
            abortQuietly(run, "Compat request interrupted");
            Thread.currentThread().interrupt();
            throw JaException.cancelled("Interrupted waiting for run completion", error);
        } catch (TimeoutException error) {
            abortQuietly(run, "Compat request timed out");
            throw JaException.networkTimeout("Timed out waiting for non-streaming run completion", error);
        } catch (ExecutionException error) {
            Throwable cause = error.getCause();
            if (cause instanceof RuntimeException runtime) {
                throw runtime;
            }
            throw JaException.internalError("Compat run execution failed", cause);
        }
    }

    /** Best-effort abort preventing background run leaks without masking the primary failure. */
    private static void abortQuietly(AgentRun<String> run, String reason) {
        try {
            run.abort(reason);
        } catch (RuntimeException abortError) {
            LOGGER.debug("Failed to abort timed-out compat run {}: {}",
                    run.runKey(), abortError.getClass().getSimpleName());
        }
    }

    /** Rejects null or blank HTTP request bodies as HTTP 400 before invoking converters. */
    private static String requireBody(String rawJson) {
        if (rawJson == null || rawJson.isBlank()) {
            throw JaException.invalidArgument("Request body cannot be blank");
        }
        return rawJson;
    }

    /**
     * Normalizes inbound client JSON syntax errors ({@link JaErrorCode#PROTOCOL_ERROR} thrown by
     * {@link JsonCodec#parseObject}) into {@link JaErrorCode#INVALID_ARGUMENT} (HTTP 400) so bad
     * client payloads are never misreported as HTTP 502 upstream errors.
     */
    private static <T> T parseClientPayload(Supplier<T> action) {
        try {
            return action.get();
        } catch (JaException error) {
            if (error.errorCode() == JaErrorCode.PROTOCOL_ERROR) {
                throw JaException.invalidArgument("Malformed JSON request body: " + error.getMessage());
            }
            throw error;
        }
    }

    /** Resolves an isolated compat {@link SessionKey} under {@code userId + ":compat"}. */
    private SessionKey resolveCompatSessionKey(
            HttpServletRequest servletRequest,
            String protocolId,
            String querySessionId,
            String payloadThreadId) {
        DemoOperatorContext operator = principalResolver.resolve(servletRequest);
        String headerSessionId = servletRequest.getHeader(SESSION_ID_HEADER);
        String rawId = firstNonBlank(querySessionId, headerSessionId, payloadThreadId);
        String sessionId = rawId == null
                ? "compat-" + protocolId + "-" + UUID.randomUUID()
                : validateSessionId(rawId);
        return new SessionKey(operator.tenantId(), operator.userId() + ":compat", sessionId);
    }

    /** Validates caller-supplied session or thread identifiers to keep store keys clean and bounded. */
    private static String validateSessionId(String raw) {
        String trimmed = raw.strip();
        if (trimmed.isEmpty() || trimmed.length() > MAX_SESSION_ID_LENGTH) {
            throw JaException.invalidArgument(
                    "sessionId/threadId must be between 1 and " + MAX_SESSION_ID_LENGTH + " characters");
        }
        for (int index = 0; index < trimmed.length(); index++) {
            char ch = trimmed.charAt(index);
            if (Character.isISOControl(ch)) {
                throw JaException.invalidArgument("sessionId/threadId contains invalid control characters");
            }
        }
        return trimmed;
    }

    /** Resolves the outbound model label from the request or falls back to the active demo config. */
    private String resolveModelId(String requestedModel) {
        if (requestedModel != null && !requestedModel.isBlank()) {
            return requestedModel.strip();
        }
        String activeModel = manager.currentConfig().model();
        return activeModel == null || activeModel.isBlank() ? "ja-agent" : activeModel;
    }

    /** Returns the first non-null, non-blank candidate value, or {@code null} if none qualify. */
    private static String firstNonBlank(String... candidates) {
        for (String candidate : candidates) {
            if (candidate != null && !candidate.isBlank()) {
                return candidate;
            }
        }
        return null;
    }

    /** Unwraps single-level async execution wrappers before error encoding. */
    private static Throwable unwrap(Throwable error) {
        if (error instanceof ExecutionException && error.getCause() != null) {
            return error.getCause();
        }
        return error;
    }
}
