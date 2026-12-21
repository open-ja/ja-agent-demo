/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.interfaces.web;

import io.github.kongweiguang.ja.agent.domain.approval.ApprovalDecision;
import io.github.kongweiguang.ja.agent.domain.run.AgentRun;
import io.github.kongweiguang.ja.agent.domain.session.AttachmentRef;
import io.github.kongweiguang.ja.agent.domain.session.StoredAttachment;
import io.github.kongweiguang.ja.demo.application.DemoNotFoundException;
import io.github.kongweiguang.ja.demo.application.DemoObservabilityService;
import io.github.kongweiguang.ja.demo.application.DemoOperatorContext;
import io.github.kongweiguang.ja.demo.application.DemoRuntimeManager;
import io.github.kongweiguang.ja.demo.domain.output.DemoOutputContracts;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ApprovalDecisionRequest;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ApprovalDecisionResponse;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ApprovalStatusResponse;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ChildRunView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ObservabilitySummary;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.OutputContractView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.RunAccepted;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.SpawnChildRequest;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.StructuredOutputView;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.Valid;
import java.time.Instant;
import java.util.List;
import java.util.Locale;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

/**
 * Phase 8 REST adapter for HITL approvals, authorized attachment previews, structured output
 * contracts and results, child-run delegation, and Micrometer-backed observability summaries.
 *
 * @author kongweiguang
 */
@RestController
@RequestMapping("/api/v1")
public class DemoPhase8Controller {
    private static final int MAX_FILENAME_LENGTH = 120;
    private static final int MAX_PREVIEW_CACHE_SECONDS = 300;

    private final DemoRuntimeManager manager;
    private final DemoObservabilityService observability;
    private final DemoOperatorPrincipalResolver principalResolver;
    private final DemoStreamEpochResolver epochResolver;

    /** Creates the Phase 8 controller with shared runtime, ownership, epoch, and metrics boundaries. */
    public DemoPhase8Controller(
            DemoRuntimeManager manager,
            DemoObservabilityService observability,
            DemoOperatorPrincipalResolver principalResolver,
            DemoStreamEpochResolver epochResolver) {
        this.manager = manager;
        this.observability = observability;
        this.principalResolver = principalResolver;
        this.epochResolver = epochResolver;
    }

    /** Returns the session's current approval batch, or a typed empty status when none is open. */
    @GetMapping("/sessions/{sessionId}/approvals")
    public ApprovalStatusResponse approvals(
            @PathVariable String sessionId, HttpServletRequest request) {
        DemoOperatorContext operator = principalResolver.resolve(request);
        var pending = manager.approvalBatch(operator.sessionKey(sessionId)).orElse(null);
        return new ApprovalStatusResponse(
                pending != null,
                pending == null
                        ? null
                        : DemoViewMapper.approvalBatch(pending.view(), pending.state()));
    }

    /** Records one human approval decision and reports whether the frozen batch resumed. */
    @PostMapping("/sessions/{sessionId}/approvals/{approvalId}/decision")
    public ResponseEntity<ApprovalDecisionResponse> decide(
            @PathVariable String sessionId,
            @PathVariable String approvalId,
            @Valid @RequestBody ApprovalDecisionRequest request,
            HttpServletRequest servletRequest) {
        if (request == null) {
            throw new IllegalArgumentException("Request body is required");
        }
        DemoOperatorContext operator = principalResolver.resolve(servletRequest);
        ApprovalDecision decision = parseDecision(request.decision());
        var outcome = manager.submitApprovalDecision(
                sessionId,
                approvalId,
                request.expectedSessionVersion(),
                decision,
                request.reason(),
                operator.identity(),
                operator);
        ApprovalDecisionResponse response = new ApprovalDecisionResponse(
                outcome.runId(),
                outcome.batchId(),
                outcome.state().name(),
                outcome.batchVersion(),
                outcome.remaining(),
                outcome.resumed(),
                epochResolver.epochFor(outcome.runId()),
                DemoViewMapper.approvalBatch(outcome.batch(), outcome.batchStatus()));
        return ResponseEntity.status(HttpStatus.ACCEPTED).body(response);
    }

    /** Explicitly resumes a run whose approval batch is ready or already restored. */
    @PostMapping("/sessions/{sessionId}/runs/{runId}/resume")
    public ResponseEntity<RunAccepted> resume(
            @PathVariable String sessionId,
            @PathVariable String runId,
            HttpServletRequest request) {
        DemoOperatorContext operator = principalResolver.resolve(request);
        AgentRun run = manager.resumeRun(sessionId, runId, operator);
        return ResponseEntity.status(HttpStatus.ACCEPTED)
                .body(new RunAccepted(
                        run.runId(), run.sessionId(), run.state().name(),
                        epochResolver.epochFor(run.runId())));
    }

    /** Serves one stored attachment strictly scoped to the requested session with safe headers. */
    @GetMapping("/sessions/{sessionId}/attachments/{attachmentId}")
    public ResponseEntity<byte[]> attachment(
            @PathVariable String sessionId,
            @PathVariable String attachmentId,
            HttpServletRequest request) {
        DemoOperatorContext operator = principalResolver.resolve(request);
        StoredAttachment stored = manager.findAttachment(sessionId, attachmentId, operator)
                .orElseThrow(() -> new DemoNotFoundException(
                        "Attachment not found: " + attachmentId));
        AttachmentRef reference = stored.reference();
        String fileName = safeFileName(
                reference.fileName(), reference.mimeType(), reference.attachmentId());
        return ResponseEntity.ok()
                .contentType(MediaType.parseMediaType(reference.mimeType()))
                .header(HttpHeaders.CONTENT_DISPOSITION, "inline; filename=\"" + fileName + "\"")
                .header("X-Content-Type-Options", "nosniff")
                .header(HttpHeaders.CACHE_CONTROL,
                        "private, max-age=" + MAX_PREVIEW_CACHE_SECONDS)
                .body(stored.content());
    }

    /** Lists all built-in structured-output contracts with their generated JSON Schemas. */
    @GetMapping("/output-contracts")
    public List<OutputContractView> outputContracts() {
        return DemoViewMapper.outputContracts(DemoOutputContracts.all());
    }

    /** Returns the validated structured-output snapshot for one structured run. */
    @GetMapping("/runs/{runId}/output")
    public StructuredOutputView output(
            @PathVariable String runId, HttpServletRequest request) {
        DemoOperatorContext operator = principalResolver.resolve(request);
        var snapshot = manager.structuredOutput(runId, operator)
                .orElseThrow(() -> new DemoNotFoundException(
                        "Structured output not found for run: " + runId));
        return DemoViewMapper.structuredOutput(snapshot);
    }

    /** Spawns one explicit child run with a frozen parent context and independent history. */
    @PostMapping("/runs/{runId}/children")
    public ResponseEntity<ChildRunView> spawnChild(
            @PathVariable String runId,
            @Valid @RequestBody SpawnChildRequest request,
            HttpServletRequest servletRequest) {
        if (request == null) {
            throw new IllegalArgumentException("Request body is required");
        }
        DemoOperatorContext operator = principalResolver.resolve(servletRequest);
        var data = manager.spawnChild(
                request.sessionId(),
                runId,
                request.task(),
                request.backgroundSummary(),
                Boolean.TRUE.equals(request.inheritContext()),
                operator);
        ChildRunView view = childView(
                data.childSessionId(),
                data.childRunId(),
                data.parentSessionId(),
                data.parentRunId(),
                data.title(),
                data.state(),
                data.turns(),
                data.summary(),
                data.errorMessage(),
                data.durationMillis(),
                data.createdAt());
        return ResponseEntity.status(HttpStatus.ACCEPTED).body(view);
    }

    /** Lists child runs created under one parent run and session. */
    @GetMapping("/runs/{runId}/children")
    public List<ChildRunView> children(
            @PathVariable String runId,
            @RequestParam String sessionId,
            HttpServletRequest request) {
        DemoOperatorContext operator = principalResolver.resolve(request);
        return manager.listChildren(sessionId, runId, operator).stream()
                .map(item -> childView(
                        item.childSessionId(),
                        item.childRunId(),
                        item.parentSessionId(),
                        item.parentRunId(),
                        item.title(),
                        item.state(),
                        item.turns(),
                        item.summary(),
                        item.errorMessage(),
                        item.durationMillis(),
                        item.createdAt()))
                .toList();
    }

    /** Returns the aggregated Micrometer-backed observability snapshot. */
    @GetMapping("/observability/summary")
    public ObservabilitySummary summary() {
        return observability.summary();
    }

    /** Accepts only human APPROVE/DENY decisions; EXPIRED remains a server-clock decision. */
    private static ApprovalDecision parseDecision(String raw) {
        if (raw == null || raw.isBlank()) {
            throw new IllegalArgumentException("decision must be APPROVE or DENY");
        }
        String normalized = raw.trim().toUpperCase(Locale.ROOT);
        return switch (normalized) {
            case "APPROVE" -> ApprovalDecision.APPROVE;
            case "DENY" -> ApprovalDecision.DENY;
            case "EXPIRED" -> throw new IllegalArgumentException(
                    "EXPIRED is determined by the server clock and cannot be submitted");
            default -> throw new IllegalArgumentException("decision must be APPROVE or DENY");
        };
    }

    /** Builds one child-run view without coupling the web layer to application record placement. */
    private static ChildRunView childView(
            String childSessionId,
            String childRunId,
            String parentSessionId,
            String parentRunId,
            String title,
            String state,
            int turns,
            String summary,
            String errorMessage,
            long durationMillis,
            Instant createdAt) {
        return DemoViewMapper.childRun(
                childSessionId,
                childRunId,
                parentSessionId,
                parentRunId,
                title,
                state,
                turns,
                summary,
                errorMessage,
                durationMillis,
                createdAt);
    }

    /** Produces an ASCII-only, header-safe filename while preserving a useful extension. */
    private static String safeFileName(String originalName, String mimeType, String attachmentId) {
        String candidate = sanitizeFileName(originalName);
        if (candidate.isBlank()) {
            String base = sanitizeFileName(attachmentId);
            if (base.isBlank()) {
                base = "attachment";
            }
            candidate = base + "." + extensionFor(mimeType);
        }
        if (candidate.length() > MAX_FILENAME_LENGTH) {
            candidate = candidate.substring(0, MAX_FILENAME_LENGTH);
        }
        if (candidate.isBlank() || ".".equals(candidate) || "..".equals(candidate)) {
            return "attachment." + extensionFor(mimeType);
        }
        return candidate;
    }

    /** Keeps only safe ASCII filename characters and removes path traversal sequences. */
    private static String sanitizeFileName(String value) {
        if (value == null || value.isBlank()) {
            return "";
        }
        StringBuilder safe = new StringBuilder(value.length());
        for (int index = 0; index < value.length(); index++) {
            char character = value.charAt(index);
            boolean allowed = (character >= 'a' && character <= 'z')
                    || (character >= 'A' && character <= 'Z')
                    || (character >= '0' && character <= '9')
                    || character == '.'
                    || character == '_'
                    || character == '-'
                    || character == ' ';
            safe.append(allowed ? character : '_');
        }
        return safe.toString().replace("..", "_").trim();
    }

    /** Maps supported attachment MIME types to a short preview file extension. */
    private static String extensionFor(String mimeType) {
        if (mimeType == null) {
            return "bin";
        }
        return switch (mimeType.toLowerCase(Locale.ROOT)) {
            case "image/png" -> "png";
            case "image/jpeg" -> "jpg";
            case "image/webp" -> "webp";
            case "image/gif" -> "gif";
            case "application/pdf" -> "pdf";
            case "text/plain" -> "txt";
            case "text/markdown" -> "md";
            case "text/csv" -> "csv";
            case "application/json" -> "json";
            default -> "bin";
        };
    }
}
