/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.interfaces.web;

import static org.assertj.core.api.Assertions.assertThat;

import io.github.kongweiguang.ja.ai.error.JaException;
import java.time.Duration;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.slf4j.MDC;
import org.springframework.http.HttpMethod;
import org.springframework.http.HttpStatus;
import org.springframework.http.ProblemDetail;
import org.springframework.http.ResponseEntity;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.web.servlet.resource.NoResourceFoundException;

/**
 * Focused contract tests for provider-error HTTP mapping and ProblemDetail metadata.
 *
 * @author kongweiguang
 */
class GlobalExceptionHandlerTest {
    private final GlobalExceptionHandler handler = new GlobalExceptionHandler();

    /** Prevents correlation state from leaking into other tests on the same thread. */
    @AfterEach
    void clearMdc() {
        MDC.clear();
    }

    /** Verifies 400/401/429/502/503 mapping plus code, requestId, and retryable metadata. */
    @Test
    void jaExceptionCategoriesMapToStableProblemResponses() {
        MDC.put(RequestCorrelationFilter.MDC_KEY, "handler-test-123");
        assertThat(handler.jaError(JaException.invalidArgument("bad")).getStatusCode())
                .isEqualTo(HttpStatus.BAD_REQUEST);
        assertThat(handler.jaError(JaException.unauthorized("bad key")).getStatusCode())
                .isEqualTo(HttpStatus.UNAUTHORIZED);
        assertThat(handler.jaError(JaException.providerError("upstream", true, 500, null))
                .getStatusCode()).isEqualTo(HttpStatus.BAD_GATEWAY);
        assertThat(handler.jaError(JaException.networkTimeout("timeout", null)).getStatusCode())
                .isEqualTo(HttpStatus.SERVICE_UNAVAILABLE);

        ResponseEntity<ProblemDetail> limited = handler.jaError(
                JaException.rateLimited("slow down", 429, Duration.ofSeconds(1)));
        assertThat(limited.getStatusCode()).isEqualTo(HttpStatus.TOO_MANY_REQUESTS);
        assertThat(limited.getBody().getProperties())
                .containsEntry("code", "A0429")
                .containsEntry("requestId", "handler-test-123")
                .containsEntry("retryable", true);
        assertThat(limited.getBody().toString()).doesNotContain("stackTrace");

        ResponseEntity<ProblemDetail> redacted = handler.jaError(
                JaException.invalidArgument("apiKey=secret-value Bearer token-value sk-abcdef123"));
        assertThat(redacted.getBody().getDetail())
                .doesNotContain("secret-value", "token-value", "sk-abcdef123")
                .contains("[redacted]");
    }

    /** Verifies explicit response-status failures preserve their HTTP status and safe reason. */
    @Test
    void responseStatusExceptionPreservesUnauthorizedMapping() {
        ResponseEntity<ProblemDetail> response = handler.responseStatus(
                new ResponseStatusException(
                        HttpStatus.UNAUTHORIZED, "Missing authenticated operator identity"));

        assertThat(response.getStatusCode()).isEqualTo(HttpStatus.UNAUTHORIZED);
        assertThat(response.getBody().getDetail())
                .isEqualTo("Missing authenticated operator identity");
        assertThat(response.getBody().getProperties()).containsEntry("code", "A0401");
    }

    /** Verifies RUN_ADMISSION_OUTCOME_UNKNOWN maps to non-retryable HTTP 409 C0409. */
    @Test
    void runAdmissionOutcomeUnknownMapsToNonRetryable409C0409() {
        MDC.put(RequestCorrelationFilter.MDC_KEY, "admission-unknown-1");
        ResponseEntity<ProblemDetail> response = handler.jaError(
                JaException.runAdmissionOutcomeUnknown("Start transaction outcome uncertain"));

        assertThat(response.getStatusCode()).isEqualTo(HttpStatus.CONFLICT);
        assertThat(response.getBody().getTitle()).isEqualTo("Run admission outcome unknown");
        assertThat(response.getBody().getDetail()).contains("operationKey");
        assertThat(response.getBody().getProperties())
                .containsEntry("code", "C0409")
                .containsEntry("errorCode", "C0409")
                .containsEntry("retryable", false)
                .containsEntry("requestId", "admission-unknown-1");
    }

    /** Verifies checked NoResourceFoundException maps cleanly to HTTP 404 ProblemDetail. */
    @Test
    void noResourceFoundExceptionMapsTo404ProblemDetail() {
        MDC.put(RequestCorrelationFilter.MDC_KEY, "missing-resource-1");
        ResponseEntity<ProblemDetail> response = handler.notFound(
                new NoResourceFoundException(HttpMethod.GET, "/api/v1/does-not-exist"));

        assertThat(response.getStatusCode()).isEqualTo(HttpStatus.NOT_FOUND);
        assertThat(response.getBody().getTitle()).isEqualTo("Not found");
        assertThat(response.getBody().getProperties())
                .containsEntry("code", "A0404")
                .containsEntry("errorCode", "A0404")
                .containsEntry("retryable", false)
                .containsEntry("requestId", "missing-resource-1");
    }

    /** Verifies input prompt-injection rejection attaches structured guardrail metadata without changing 403/A0403. */
    @Test
    void inputGuardrailRejectionIncludesStructuredGuardrailMetadata() {
        MDC.put(RequestCorrelationFilter.MDC_KEY, "guardrail-1");
        ResponseEntity<ProblemDetail> response = handler.jaError(
                JaException.executionRejected("Input was rejected by prompt-injection safety policy."));

        assertThat(response.getStatusCode()).isEqualTo(HttpStatus.FORBIDDEN);
        assertThat(response.getBody().getProperties())
                .containsEntry("code", "A0403")
                .containsEntry("errorCode", "A0403")
                .containsEntry("retryable", false)
                .containsEntry("guardrail", java.util.Map.of(
                        "stage", "INPUT",
                        "action", "BLOCK",
                        "guardrailName", "PromptInjectionGuardrail"));
    }

    /** Verifies ContentLengthGuardrail default safe message attaches ContentLengthGuardrail metadata. */
    @Test
    void contentLengthGuardrailDefaultMessageIncludesStructuredMetadata() {
        MDC.put(RequestCorrelationFilter.MDC_KEY, "guardrail-len-1");
        ResponseEntity<ProblemDetail> response = handler.jaError(
                JaException.executionRejected("Content exceeds the configured length limit."));

        assertThat(response.getStatusCode()).isEqualTo(HttpStatus.FORBIDDEN);
        assertThat(response.getBody().getProperties())
                .containsEntry("code", "A0403")
                .containsEntry("errorCode", "A0403")
                .containsEntry("retryable", false)
                .containsEntry("guardrail", java.util.Map.of(
                        "stage", "INPUT",
                        "action", "BLOCK",
                        "guardrailName", "ContentLengthGuardrail"));
    }
}
