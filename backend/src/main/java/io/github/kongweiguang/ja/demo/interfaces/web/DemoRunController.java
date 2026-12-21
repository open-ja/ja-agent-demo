/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.interfaces.web;

import io.github.kongweiguang.ja.agent.domain.run.AgentRun;
import io.github.kongweiguang.ja.demo.application.DemoRuntimeManager;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.AbortRequest;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.AbortResponse;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.QueueResponse;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.RunAccepted;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.RunRequest;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.TextRequest;
import io.github.kongweiguang.ja.spring.web.AgentSseBridge;
import jakarta.validation.Valid;
import java.time.Duration;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

/**
 * Two-step run acceptance, reconnectable SSE, steering, follow-up, and abort endpoints.
 *
 * @author kongweiguang
 */
@RestController
@RequestMapping("/api/v1")
public class DemoRunController {
    private static final Duration SSE_TIMEOUT = Duration.ofMinutes(30);

    private final DemoRuntimeManager manager;
    private final AgentSseBridge sseBridge;

    /** Creates the run controller with the Starter's reconnectable SSE bridge. */
    public DemoRunController(DemoRuntimeManager manager, AgentSseBridge sseBridge) {
        this.manager = manager;
        this.sseBridge = sseBridge;
    }

    /** Accepts a prompt and returns its run handle before the background execution finishes. */
    @PostMapping("/sessions/{sessionId}/runs")
    public ResponseEntity<RunAccepted> start(
            @PathVariable String sessionId, @Valid @RequestBody RunRequest request) {
        if (request == null) {
            throw new IllegalArgumentException("Request body is required");
        }
        AgentRun run = manager.startRun(sessionId, request.text(), request.operationKey());
        return ResponseEntity.status(HttpStatus.ACCEPTED)
                .body(new RunAccepted(run.runId(), run.sessionId(), run.state().name()));
    }

    /** Delegates replay and live subscription directly to the Starter's AgentSseBridge. */
    @GetMapping(value = "/runs/{runId}/events", produces = MediaType.TEXT_EVENT_STREAM_VALUE)
    public SseEmitter events(
            @PathVariable String runId,
            @RequestHeader(value = "Last-Event-ID", required = false) String lastEventId,
            @RequestParam(value = "afterSequence", required = false) String afterSequence) {
        long after = afterSequence(lastEventId, afterSequence);
        return sseBridge.bridge(manager.requireRun(runId), after, SSE_TIMEOUT);
    }

    /** Queues an inner-loop steering message for an active run. */
    @PostMapping("/runs/{runId}/steer")
    public ResponseEntity<QueueResponse> steer(
            @PathVariable String runId, @Valid @RequestBody TextRequest request) {
        manager.steer(runId, text(request));
        return ResponseEntity.accepted().body(new QueueResponse(true, "steer"));
    }

    /** Queues an outer-loop follow-up message for an active run. */
    @PostMapping("/runs/{runId}/follow-up")
    public ResponseEntity<QueueResponse> followUp(
            @PathVariable String runId, @Valid @RequestBody TextRequest request) {
        manager.followUp(runId, text(request));
        return ResponseEntity.accepted().body(new QueueResponse(true, "followUp"));
    }

    /** Requests cooperative cancellation without waiting for the terminal SSE event. */
    @PostMapping("/runs/{runId}/abort")
    public ResponseEntity<AbortResponse> abort(
            @PathVariable String runId, @Valid @RequestBody(required = false) AbortRequest request) {
        manager.abort(runId, request == null ? null : request.reason());
        return ResponseEntity.accepted().body(new AbortResponse(true));
    }

    /** Validates the optional text body shared by steering and follow-up. */
    private static String text(TextRequest request) {
        if (request == null) {
            throw new IllegalArgumentException("Request body is required");
        }
        return request.text();
    }

    /** Parses Last-Event-ID first, then the query fallback, rejecting negative or malformed values. */
    private static long afterSequence(String lastEventId, String afterSequence) {
        String value = lastEventId == null || lastEventId.isBlank() ? afterSequence : lastEventId;
        if (value == null || value.isBlank()) {
            return 0L;
        }
        try {
            long parsed = Long.parseLong(value.trim());
            if (parsed < 0) {
                throw new IllegalArgumentException("afterSequence must be non-negative");
            }
            return parsed;
        } catch (NumberFormatException error) {
            throw new IllegalArgumentException("afterSequence must be a non-negative integer", error);
        }
    }
}
