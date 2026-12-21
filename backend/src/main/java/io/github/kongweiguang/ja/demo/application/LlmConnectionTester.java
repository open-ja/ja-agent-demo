/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.application;

import io.github.kongweiguang.ja.ai.domain.error.JaException;
import io.github.kongweiguang.ja.ai.domain.model.AssistantMessage;
import io.github.kongweiguang.ja.ai.domain.model.CompletionRequest;
import io.github.kongweiguang.ja.ai.domain.model.ModelRef;
import io.github.kongweiguang.ja.ai.domain.model.StopReason;
import io.github.kongweiguang.ja.ai.domain.model.ThinkingLevel;
import io.github.kongweiguang.ja.ai.domain.model.UserMessage;
import io.github.kongweiguang.ja.ai.domain.spi.ModelProvider;
import io.github.kongweiguang.ja.ai.domain.spi.ProviderRegistry;
import io.github.kongweiguang.ja.ai.domain.stream.AssistantMessageEvent;
import io.github.kongweiguang.ja.ai.domain.stream.CancellationTokenSource;
import io.github.kongweiguang.ja.ai.domain.stream.EventStream;
import java.time.Duration;
import java.util.Objects;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import org.springframework.stereotype.Component;

/**
 * Application service for a minimal real-provider probe which does not mutate session history.
 *
 * <p>The probe uses the same route, credential resolver, registry, transport, and streaming parser
 * as normal runs. Upstream response bodies and stack traces are never copied into its error result.
 *
 * @author kongweiguang
 */
@Component
public class LlmConnectionTester {
    private static final int MAX_REPLY_CODE_POINTS = 500;
    private static final int PROBE_MAX_TOKENS = 64;

    private final DemoRuntimeManager manager;
    private final DemoProperties properties;

    /** Creates the probe which reads one atomic runtime snapshot per invocation. */
    public LlmConnectionTester(DemoRuntimeManager manager, DemoProperties properties) {
        this.manager = Objects.requireNonNull(manager, "manager");
        this.properties = Objects.requireNonNull(properties, "properties");
    }

    /** Executes one bounded probe and converts every failure to a safe result value. */
    public Result test() {
        return probe(manager.currentSnapshot());
    }

    /**
     * Probes one captured runtime snapshot without consulting mutable active state.
     *
     * <p>Configuration, route-scoped credential binding, and provider registry all come from the
     * same immutable generation, so a concurrent hot swap cannot mix an old model route with a new
     * credential or registry.
     */
    Result probe(DemoRuntimeManager.RuntimeSnapshot snapshot) {
        Objects.requireNonNull(snapshot, "snapshot");
        RuntimeConfig config = snapshot.config();
        long started = System.nanoTime();
        if (config.isDemo()) {
            return new Result(
                    true,
                    elapsedMillis(started),
                    config.model(),
                    "Demo provider is ready; no network request was made.",
                    null);
        }

        Duration configuredTimeout = properties.getConnectionTestTimeout();
        if (configuredTimeout == null || configuredTimeout.isZero() || configuredTimeout.isNegative()) {
            throw new IllegalArgumentException("ja.demo.connection-test-timeout must be positive");
        }
        ModelRef model = RuntimeRouteFactory.modelRef(config, properties);
        CompletionRequest request = CompletionRequest.builder()
                .model(model)
                .systemPrompt("Connectivity probe only. Reply with exactly OK.")
                .addMessage(UserMessage.text("Reply with exactly OK."))
                .thinkingLevel(ThinkingLevel.OFF)
                .temperature(0.0)
                .maxTokens(PROBE_MAX_TOKENS)
                .metadata("purpose", "connection-test")
                .build();

        ProviderRegistry providerRegistry = snapshot.providerRegistry();
        try (CancellationTokenSource cancellation = new CancellationTokenSource()) {
            ModelProvider provider = providerRegistry.resolve(model);
            try (EventStream<AssistantMessageEvent, AssistantMessage> stream =
                    provider.stream(request, cancellation)) {
                AssistantMessage response = stream.result()
                        .toCompletableFuture()
                        .get(configuredTimeout.toMillis(), TimeUnit.MILLISECONDS);
                return evaluateResponse(started, config, response);
            }
        } catch (TimeoutException error) {
            return failure(started, config, "Connection probe timed out");
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            return failure(started, config, "Connection probe was interrupted");
        } catch (ExecutionException error) {
            return failure(started, config, safeError(error.getCause()));
        } catch (RuntimeException error) {
            return failure(started, config, safeError(error));
        }
    }

    /**
     * Evaluates a probe response for truthful success: visible text must be non-blank and the stop
     * reason must be a normal completion.
     *
     * <p>A reasoning-only, truncated, or empty completion is reported as a failure with a diagnostic
     * that names the tested capability ({@code chat-completion}) and the observed stop reason, so
     * the UI never shows a misleading green check for an unusable model response.
     */
    private static Result evaluateResponse(
            long started, RuntimeConfig config, AssistantMessage response) {
        String text = response.text();
        StopReason stopReason = response.stopReason();
        boolean hasVisibleText = text != null && !text.isBlank();
        boolean normalStop = stopReason == StopReason.STOP;

        if (hasVisibleText && normalStop) {
            return new Result(
                    true,
                    elapsedMillis(started),
                    config.model(),
                    clip(text),
                    null);
        }

        String diagnostic = "chat-completion probe returned no usable visible text"
                + " (stopReason=" + stopReason
                + ", visibleText=" + (hasVisibleText ? "present" : "empty")
                + ")";
        return new Result(
                false,
                elapsedMillis(started),
                config.model(),
                hasVisibleText ? clip(text) : null,
                diagnostic);
    }

    /** Converts a failure to a result while preserving the actual elapsed observation window. */
    private static Result failure(long started, RuntimeConfig config, String error) {
        return new Result(false, elapsedMillis(started), config.model(), null, error);
    }

    /** Maps provider failures to stable safe categories without returning upstream payloads. */
    private static String safeError(Throwable error) {
        Throwable current = error;
        while ((current instanceof ExecutionException || current instanceof java.util.concurrent.CompletionException)
                && current.getCause() != null) {
            current = current.getCause();
        }
        if (current instanceof JaException jaException) {
            return switch (jaException.errorCode()) {
                case UNAUTHORIZED -> "Upstream authentication failed (" + jaException.code() + ")";
                case RATE_LIMITED -> "Upstream rate limit exceeded (" + jaException.code() + ")";
                case NETWORK_TIMEOUT -> "Upstream request timed out (" + jaException.code() + ")";
                case PROVIDER_ERROR -> "Upstream provider failed (" + jaException.code() + ")";
                case PROTOCOL_ERROR -> "Upstream protocol was invalid (" + jaException.code() + ")";
                case PROVIDER_NOT_FOUND -> "No provider is registered for this API (" + jaException.code() + ")";
                default -> "Connection probe failed (" + jaException.code() + ")";
            };
        }
        return "Connection probe failed before a valid response was received";
    }

    /** Returns a monotonic elapsed millisecond value. */
    private static long elapsedMillis(long started) {
        return TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started);
    }

    /** Clips probe output by code point so a delta cannot split a surrogate pair. */
    private static String clip(String value) {
        if (value.codePointCount(0, value.length()) <= MAX_REPLY_CODE_POINTS) {
            return value;
        }
        return value.substring(0, value.offsetByCodePoints(0, MAX_REPLY_CODE_POINTS)) + "…";
    }

    /** Immutable application-level probe result. */
    public record Result(boolean ok, long latencyMs, String model, String reply, String error) {
    }
}
