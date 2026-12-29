/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.interfaces.web;

import io.github.kongweiguang.ja.agent.session.SessionBusyException;
import io.github.kongweiguang.ja.agent.session.SessionConflictException;
import io.github.kongweiguang.ja.agent.session.SessionNotFoundException;
import io.github.kongweiguang.ja.ai.error.JaErrorCode;
import io.github.kongweiguang.ja.ai.error.JaException;
import io.github.kongweiguang.ja.demo.application.DemoNotFoundException;
import jakarta.validation.ConstraintViolationException;
import java.util.Locale;
import java.util.Map;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.slf4j.MDC;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ProblemDetail;
import org.springframework.http.ResponseEntity;
import org.springframework.http.converter.HttpMessageNotReadableException;
import org.springframework.validation.FieldError;
import org.springframework.web.HttpMediaTypeNotSupportedException;
import org.springframework.web.HttpRequestMethodNotSupportedException;
import org.springframework.web.bind.MethodArgumentNotValidException;
import org.springframework.web.bind.MissingRequestHeaderException;
import org.springframework.web.bind.MissingServletRequestParameterException;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.RestControllerAdvice;
import org.springframework.web.method.annotation.HandlerMethodValidationException;
import org.springframework.web.method.annotation.MethodArgumentTypeMismatchException;
import org.springframework.web.multipart.MaxUploadSizeExceededException;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.web.servlet.resource.NoResourceFoundException;

/**
 * Uniform RFC 7807 error boundary mapped cleanly to Ja 1.0 error codes with safe redaction.
 *
 * @author kongweiguang
 */
@RestControllerAdvice
public class GlobalExceptionHandler {
    private static final Logger LOGGER = LoggerFactory.getLogger(GlobalExceptionHandler.class);

    /** Maps missing sessions, runs, Skills, entries, and static resources to 404. */
    @ExceptionHandler({SessionNotFoundException.class, DemoNotFoundException.class, NoResourceFoundException.class})
    public ResponseEntity<ProblemDetail> notFound(Exception error) {
        return problem(HttpStatus.NOT_FOUND, "Not found", safeMessage(error), "A0404", false);
    }

    /** Maps serial-session and optimistic-version conflicts to 409. */
    @ExceptionHandler({SessionBusyException.class, SessionConflictException.class})
    public ResponseEntity<ProblemDetail> conflict(RuntimeException error) {
        boolean retryable = error instanceof SessionBusyException;
        return problem(HttpStatus.CONFLICT, "Session conflict", safeMessage(error), "A0409", retryable);
    }

    /** Maps Bean Validation failures without exposing rejected field values. */
    @ExceptionHandler(MethodArgumentNotValidException.class)
    public ResponseEntity<ProblemDetail> validation(MethodArgumentNotValidException error) {
        String detail = error.getBindingResult().getFieldErrors().stream()
                .findFirst()
                .map(GlobalExceptionHandler::fieldError)
                .orElse("Request validation failed");
        return problem(HttpStatus.BAD_REQUEST, "Invalid request", detail, "A0400", false);
    }

    /** Maps method-parameter constraint violations without exposing rejected values. */
    @ExceptionHandler(ConstraintViolationException.class)
    public ResponseEntity<ProblemDetail> constraintViolation(ConstraintViolationException error) {
        String detail = error.getConstraintViolations().stream()
                .findFirst()
                .map(violation -> violation.getPropertyPath() + ": " + violation.getMessage())
                .orElse("Request validation failed");
        return problem(HttpStatus.BAD_REQUEST, "Invalid request", safeText(detail), "A0400", false);
    }

    /** Maps malformed JSON, missing parameters, and type conversion failures to 400. */
    @ExceptionHandler({
        HttpMessageNotReadableException.class,
        MissingServletRequestParameterException.class,
        MissingRequestHeaderException.class,
        MethodArgumentTypeMismatchException.class,
        HandlerMethodValidationException.class
    })
    public ResponseEntity<ProblemDetail> malformed(Exception error) {
        return problem(HttpStatus.BAD_REQUEST, "Invalid request",
                "Malformed or missing request parameter", "A0400", false);
    }

    /** Preserves HTTP 405 semantics. */
    @ExceptionHandler(HttpRequestMethodNotSupportedException.class)
    public ResponseEntity<ProblemDetail> methodNotSupported(HttpRequestMethodNotSupportedException error) {
        return problem(HttpStatus.METHOD_NOT_ALLOWED, "Method not allowed",
                "The HTTP method is not supported for this resource", "A0405", false);
    }

    /** Preserves HTTP 415 semantics. */
    @ExceptionHandler(HttpMediaTypeNotSupportedException.class)
    public ResponseEntity<ProblemDetail> mediaTypeNotSupported(HttpMediaTypeNotSupportedException error) {
        return problem(HttpStatus.UNSUPPORTED_MEDIA_TYPE, "Unsupported media type",
                "The request content type is not supported", "A0415", false);
    }

    /** Maps every Ja 1.0 {@link JaErrorCode} cleanly without exposing stack traces or causes. */
    @ExceptionHandler(JaException.class)
    public ResponseEntity<ProblemDetail> jaError(JaException error) {
        HttpStatus status = switch (error.errorCode()) {
            case INVALID_ARGUMENT, DIAGNOSTIC_INVALID, CLIENT_ERROR, INVALID_ATTACHMENT ->
                    HttpStatus.BAD_REQUEST;
            case UNAUTHORIZED -> HttpStatus.UNAUTHORIZED;
            case EXECUTION_REJECTED -> HttpStatus.FORBIDDEN;
            case RATE_LIMITED, BUDGET_EXCEEDED -> HttpStatus.TOO_MANY_REQUESTS;
            case PROVIDER_ERROR, PROTOCOL_ERROR -> HttpStatus.BAD_GATEWAY;
            case NETWORK_TIMEOUT, PROVIDER_NOT_FOUND, SLOW_SUBSCRIBER ->
                    HttpStatus.SERVICE_UNAVAILABLE;
            case TOOL_TIMEOUT -> HttpStatus.GATEWAY_TIMEOUT;
            case CANCELLED, SUSPENSION_CONFLICT, RUN_OUTCOME_UNKNOWN, RUN_ADMISSION_OUTCOME_UNKNOWN ->
                    HttpStatus.CONFLICT;
            case SUSPENSION_EXPIRED -> HttpStatus.GONE;
            case UNSUPPORTED_MEDIA -> HttpStatus.UNSUPPORTED_MEDIA_TYPE;
            case ATTACHMENT_TOO_LARGE, REQUEST_TOO_LARGE -> HttpStatus.PAYLOAD_TOO_LARGE;
            case OUTPUT_VALIDATION_FAILED, UNSUPPORTED_RESPONSE_FORMAT,
                    CONTEXT_LENGTH_EXCEEDED, CONTEXT_BUDGET_EXCEEDED, LOOP_DETECTED ->
                    HttpStatus.UNPROCESSABLE_ENTITY;
            case INTERNAL_ERROR -> HttpStatus.INTERNAL_SERVER_ERROR;
        };
        boolean admissionUnknown = error.errorCode() == JaErrorCode.RUN_ADMISSION_OUTCOME_UNKNOWN;
        String title = admissionUnknown ? "Run admission outcome unknown" : "Agent request error";
        String detail = status.is5xxServerError()
                ? "The agent request could not be completed"
                : admissionUnknown
                        ? safeMessage(error)
                                + " Do not retry with a new operationKey; query the existing operationKey to reconcile."
                        : safeMessage(error);
        if (status.is5xxServerError()) {
            LOGGER.warn("Agent request failed requestId={} code={} category={}",
                    requestId(), error.code(), error.errorCode());
        }
        ResponseEntity<ProblemDetail> response = problem(
                status, title, detail, error.code(), !admissionUnknown && error.retryable());
        if (error.errorCode() == JaErrorCode.EXECUTION_REJECTED) {
            Map<String, String> guardrailMeta = detectInputGuardrailMetadata(detail);
            if (guardrailMeta != null && response.getBody() != null) {
                response.getBody().setProperty("guardrail", guardrailMeta);
            }
        }
        return response;
    }

    /** Extracts structured metadata for input content-guardrail rejections so UI can render a calm notice. */
    private static Map<String, String> detectInputGuardrailMetadata(String detail) {
        if (detail == null || detail.isBlank()) {
            return null;
        }
        String lower = detail.toLowerCase(Locale.ROOT);
        if (lower.contains("prompt-injection") || lower.contains("prompt injection")) {
            return Map.of(
                    "stage", "INPUT",
                    "action", "BLOCK",
                    "guardrailName", "PromptInjectionGuardrail");
        }
        if (lower.contains("length limit")
                || lower.contains("exceeds the configured length")
                || (lower.contains("input")
                        && (lower.contains("length")
                                || lower.contains("too long")
                                || lower.contains("maxchars")
                                || lower.contains("max chars")))) {
            return Map.of(
                    "stage", "INPUT",
                    "action", "BLOCK",
                    "guardrailName", "ContentLengthGuardrail");
        }
        return null;
    }

    /** Maps Servlet multipart size rejections to HTTP 413. */
    @ExceptionHandler(MaxUploadSizeExceededException.class)
    public ResponseEntity<ProblemDetail> uploadTooLarge(MaxUploadSizeExceededException error) {
        return problem(
                HttpStatus.PAYLOAD_TOO_LARGE,
                "Payload too large",
                "The uploaded attachment exceeds the server size limit",
                JaErrorCode.ATTACHMENT_TOO_LARGE.code(),
                false);
    }

    /** Preserves explicit Spring status rejections such as fail-closed 401 identity errors. */
    @ExceptionHandler(ResponseStatusException.class)
    public ResponseEntity<ProblemDetail> responseStatus(ResponseStatusException error) {
        HttpStatus status = HttpStatus.valueOf(error.getStatusCode().value());
        String detail = error.getReason() == null || error.getReason().isBlank()
                ? status.getReasonPhrase()
                : error.getReason();
        return problem(
                status,
                status.getReasonPhrase(),
                detail,
                "A" + String.format(Locale.ROOT, "%04d", status.value()),
                false);
    }

    /** Maps ordinary illegal arguments to 400. */
    @ExceptionHandler(IllegalArgumentException.class)
    public ResponseEntity<ProblemDetail> badRequest(RuntimeException error) {
        return problem(HttpStatus.BAD_REQUEST, "Invalid request", safeMessage(error), "A0400", false);
    }

    /** Contains unexpected failures behind a generic 500 ProblemDetail. */
    @ExceptionHandler(Exception.class)
    public ResponseEntity<ProblemDetail> internal(Exception error) {
        LOGGER.error("Unhandled demo API failure requestId={} type={}",
                requestId(), error.getClass().getSimpleName());
        return problem(HttpStatus.INTERNAL_SERVER_ERROR, "Internal server error",
                "An unexpected internal error occurred", "B0001", false);
    }

    private static ResponseEntity<ProblemDetail> problem(
            HttpStatus status, String title, String detail, String code, boolean retryable) {
        ProblemDetail body = ProblemDetail.forStatusAndDetail(status, safeText(detail));
        body.setTitle(title);
        body.setProperty("code", code);
        body.setProperty("errorCode", code);
        body.setProperty("requestId", requestId());
        body.setProperty("retryable", retryable);
        return ResponseEntity.status(status)
                .contentType(MediaType.APPLICATION_PROBLEM_JSON)
                .body(body);
    }

    private static String fieldError(FieldError error) {
        return safeText(error.getField() + ": " + error.getDefaultMessage());
    }

    private static String requestId() {
        String value = MDC.get(RequestCorrelationFilter.MDC_KEY);
        return value == null || value.isBlank() ? "unknown" : value;
    }

    private static String safeMessage(Throwable error) {
        return safeText(error.getMessage() == null || error.getMessage().isBlank()
                ? "Request could not be processed"
                : error.getMessage());
    }

    private static String safeText(String value) {
        return SafeText.clean(value, 500);
    }
}
