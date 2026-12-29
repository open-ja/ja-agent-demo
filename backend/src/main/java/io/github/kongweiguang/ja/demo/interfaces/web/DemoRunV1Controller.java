/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.interfaces.web;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.github.kongweiguang.ja.agent.delivery.EventDelivery;
import io.github.kongweiguang.ja.agent.delivery.DeliveryCursor;
import io.github.kongweiguang.ja.agent.execution.intent.OutcomeDisposition;
import io.github.kongweiguang.ja.agent.store.StoredRun;
import io.github.kongweiguang.ja.agent.store.command.SuspensionSubmitResult;
import io.github.kongweiguang.ja.agent.suspension.ChildWaitResult;
import io.github.kongweiguang.ja.agent.suspension.SuspensionBatch;
import io.github.kongweiguang.ja.agent.tool.ToolOutputSlice;
import io.github.kongweiguang.ja.ai.error.JaException;
import io.github.kongweiguang.ja.ai.model.AttachmentContent;
import io.github.kongweiguang.ja.ai.model.ThinkingLevel;
import io.github.kongweiguang.ja.demo.application.DemoOperatorContext;
import io.github.kongweiguang.ja.demo.application.DemoRuntimeManager;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ChildCancelRequest;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ChildCancelResponse;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ChildRunView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ChildWaitRequestBody;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ChildWaitResponse;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ProfileSummaryView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ResolveOutcomeRequest;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.RunAcceptedResponse;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.RunCommandRequest;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.RunCommandResponse;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.RunLifecycleReasonRequest;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.RunSnapshotView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.SpawnChildRequest;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.StartRunRequest;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.StructuredOutputView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.SuspensionStatusResponse;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.SuspensionSubmitRequest;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.SuspensionSubmitResponse;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ToolOutputSliceView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.UnknownOutcomeView;
import io.github.kongweiguang.ja.spring.web.AgentSseBridge;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import jakarta.validation.Valid;
import java.io.IOException;
import java.io.InputStream;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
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
import org.springframework.web.bind.annotation.RequestPart;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.multipart.MultipartFile;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

/**
 * Unified Ja 1.0 {@code /api/v1} resource controller for profiles, runs, dual-cursor SSE,
 * commands, suspensions, child runs, unknown-outcome reconciliation, and structured outputs.
 *
 * <p>Every endpoint derives {@link DemoOperatorContext} strictly server-side through {@link
 * DemoOperatorPrincipalResolver} and never trusts client-supplied tenant, user, or role fields.
 *
 * @author kongweiguang
 */
@RestController
@RequestMapping("/api/v1")
public class DemoRunV1Controller {
    private static final Duration SSE_TIMEOUT = Duration.ofMinutes(30);
    private static final String STREAM_EPOCH_HEADER = "X-Ja-Stream-Epoch";
    private static final ObjectMapper REQUEST_MAPPER = new ObjectMapper()
            .configure(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES, false);

    private final DemoRuntimeManager manager;
    private final AgentSseBridge sseBridge;
    private final DemoOperatorPrincipalResolver principalResolver;

    /** Creates the controller around the shared runtime, SSE bridge, and principal resolver. */
    public DemoRunV1Controller(
            DemoRuntimeManager manager,
            AgentSseBridge sseBridge,
            DemoOperatorPrincipalResolver principalResolver) {
        this.manager = manager;
        this.sseBridge = sseBridge;
        this.principalResolver = principalResolver;
    }

    /** Lists server-registered run profiles and their budget/tool ceilings. */
    @GetMapping("/profiles")
    public List<ProfileSummaryView> profiles() {
        return manager.profiles().stream().map(DemoViewMapper::profile).toList();
    }

    /** Accepts a JSON run start request and returns HTTP 202. */
    @PostMapping(value = "/sessions/{sid}/runs", consumes = MediaType.APPLICATION_JSON_VALUE)
    public ResponseEntity<RunAcceptedResponse> startRun(
            @PathVariable String sid,
            @Valid @RequestBody StartRunRequest request,
            HttpServletRequest servletRequest) {
        DemoOperatorContext operator = principalResolver.resolve(servletRequest);
        return acceptRun(sid, request, List.of(), operator);
    }

    /** Accepts a multipart run request with validated image or document attachments. */
    @PostMapping(value = "/sessions/{sid}/runs", consumes = MediaType.MULTIPART_FORM_DATA_VALUE)
    public ResponseEntity<RunAcceptedResponse> startRunMultipart(
            @PathVariable String sid,
            @RequestPart(value = "request", required = false) String requestJson,
            @RequestPart(value = "files", required = false) List<MultipartFile> files,
            HttpServletRequest servletRequest) {
        StartRunRequest request = parseRequest(requestJson);
        List<AttachmentContent> attachments = readAttachments(files);
        DemoOperatorContext operator = principalResolver.resolve(servletRequest);
        return acceptRun(sid, request, attachments, operator);
    }

    /** Returns the authoritative store-backed {@link RunSnapshotView} for one owned run. */
    @GetMapping("/sessions/{sid}/runs/{rid}")
    public RunSnapshotView runSnapshot(
            @PathVariable String sid,
            @PathVariable String rid,
            HttpServletRequest request) {
        DemoOperatorContext operator = principalResolver.resolve(request);
        StoredRun stored = manager.requireRun(sid, rid, operator);
        return buildSnapshot(sid, rid, stored, operator);
    }

    /**
     * Streams milestone journal replay and live frames via the thin Starter {@link AgentSseBridge}.
     *
     * <p>Disconnects or timeouts only unsubscribe the observer and never cancel the background run.
     */
    @GetMapping(value = "/sessions/{sid}/runs/{rid}/events", produces = MediaType.TEXT_EVENT_STREAM_VALUE)
    public SseEmitter events(
            @PathVariable String sid,
            @PathVariable String rid,
            @RequestHeader(value = "Last-Event-ID", required = false) String lastEventId,
            @RequestParam(value = "afterCursor", required = false) String afterCursor,
            HttpServletResponse response,
            HttpServletRequest request) {
        DemoOperatorContext operator = principalResolver.resolve(request);
        StoredRun stored = manager.requireRun(sid, rid, operator);
        DeliveryCursor cursor = resolveCursor(lastEventId, afterCursor);
        response.setHeader(STREAM_EPOCH_HEADER, streamEpoch());
        return sseBridge.bridge(stored.key(), cursor, SSE_TIMEOUT);
    }

    /** Sends a {@code STEER}, {@code FOLLOW_UP}, {@code CANCEL}, {@code PAUSE}, or {@code RESUME} command. */
    @PostMapping("/sessions/{sid}/runs/{rid}/commands")
    public ResponseEntity<RunCommandResponse> command(
            @PathVariable String sid,
            @PathVariable String rid,
            @Valid @RequestBody RunCommandRequest request,
            HttpServletRequest servletRequest) {
        DemoOperatorContext operator = principalResolver.resolve(servletRequest);
        DemoRuntimeManager.RunCommandResult result = manager.sendCommand(
                sid, rid, request.type(), request.text(), request.reason(), request.operationKey(), operator);
        return ResponseEntity.accepted().body(new RunCommandResponse(
                result.sessionId(),
                result.runId(),
                result.command(),
                result.accepted(),
                result.state(),
                result.newlyRequested(),
                result.terminal()));
    }

    /** Requests a safe-boundary pause for an active owned run. */
    @PostMapping("/sessions/{sid}/runs/{rid}/pause")
    public ResponseEntity<RunCommandResponse> pauseRun(
            @PathVariable String sid,
            @PathVariable String rid,
            @Valid @RequestBody(required = false) RunLifecycleReasonRequest request,
            HttpServletRequest servletRequest) {
        DemoOperatorContext operator = principalResolver.resolve(servletRequest);
        DemoRuntimeManager.RunCommandResult result = manager.pauseRun(
                sid, rid, request == null ? null : request.reason(), operator);
        return ResponseEntity.accepted().body(new RunCommandResponse(
                result.sessionId(),
                result.runId(),
                result.command(),
                result.accepted(),
                result.state(),
                result.newlyRequested(),
                result.terminal()));
    }

    /** Resumes a paused owned run. */
    @PostMapping("/sessions/{sid}/runs/{rid}/resume")
    public ResponseEntity<RunCommandResponse> resumeRun(
            @PathVariable String sid,
            @PathVariable String rid,
            @Valid @RequestBody(required = false) RunLifecycleReasonRequest request,
            HttpServletRequest servletRequest) {
        DemoOperatorContext operator = principalResolver.resolve(servletRequest);
        DemoRuntimeManager.RunCommandResult result = manager.resumeRun(
                sid, rid, request == null ? null : request.reason(), operator);
        return ResponseEntity.accepted().body(new RunCommandResponse(
                result.sessionId(),
                result.runId(),
                result.command(),
                result.accepted(),
                result.state(),
                result.newlyRequested(),
                result.terminal()));
    }

    /** Reads a paged slice or literal substring search inside an offloaded tool output. */
    @GetMapping("/sessions/{sid}/tool-outputs/{outputId}")
    public ToolOutputSliceView toolOutput(
            @PathVariable String sid,
            @PathVariable String outputId,
            @RequestParam(defaultValue = "1") int startLine,
            @RequestParam(defaultValue = "200") int maxLines,
            @RequestParam(required = false) String query,
            HttpServletRequest request) {
        DemoOperatorContext operator = principalResolver.resolve(request);
        ToolOutputSlice slice = manager.readToolOutput(sid, outputId, startLine, maxLines, query, operator);
        return DemoViewMapper.toolOutputSlice(slice);
    }

    /** Returns the open or ready unified suspension batch for an owned run. */
    @GetMapping("/sessions/{sid}/runs/{rid}/suspension")
    public SuspensionStatusResponse suspension(
            @PathVariable String sid,
            @PathVariable String rid,
            HttpServletRequest request) {
        DemoOperatorContext operator = principalResolver.resolve(request);
        SuspensionBatch batch = manager.openSuspension(sid, rid, operator).orElse(null);
        return new SuspensionStatusResponse(batch != null, DemoViewMapper.suspensionBatch(batch));
    }

    /** Submits an approval decision or typed interactive input answer with CAS protection. */
    @PostMapping("/sessions/{sid}/runs/{rid}/suspension/items/{iid}")
    public ResponseEntity<SuspensionSubmitResponse> submitSuspensionItem(
            @PathVariable String sid,
            @PathVariable String rid,
            @PathVariable String iid,
            @Valid @RequestBody SuspensionSubmitRequest request,
            HttpServletRequest servletRequest) {
        DemoOperatorContext operator = principalResolver.resolve(servletRequest);
        SuspensionSubmitResult result = manager.submitSuspensionItem(
                sid,
                rid,
                iid,
                request.batchId(),
                request.expectedRevision(),
                request.operationKey(),
                request.decision(),
                request.reason(),
                request.values(),
                request.externalContent(),
                request.externalIsError(),
                request.externalDetails(),
                operator);
        SuspensionBatch batch = result.batch();
        return ResponseEntity.accepted().body(new SuspensionSubmitResponse(
                rid,
                batch.batchId(),
                batch.revision(),
                batch.state().name(),
                result.item().state().name(),
                result.becameReady(),
                streamEpoch(),
                DemoViewMapper.suspensionBatch(batch)));
    }

    /** Lists all child runs spawned under an owned parent run. */
    @GetMapping("/sessions/{sid}/runs/{rid}/children")
    public List<ChildRunView> children(
            @PathVariable String sid,
            @PathVariable String rid,
            HttpServletRequest request) {
        DemoOperatorContext operator = principalResolver.resolve(request);
        List<StoredRun> children = manager.listChildren(sid, rid, operator);
        var projections = manager.childRunProjections(children);
        return children.stream()
                .map(child -> {
                    var projection = projections.get(child.runId());
                    return DemoViewMapper.childRun(
                            child,
                            projection == null ? null : projection.title(),
                            projection == null ? null : projection.summary());
                })
                .toList();
    }

    /** Spawns an isolated role-profile child run under an owned parent run. */
    @PostMapping("/sessions/{sid}/runs/{rid}/children")
    public ResponseEntity<ChildRunView> spawnChild(
            @PathVariable String sid,
            @PathVariable String rid,
            @Valid @RequestBody SpawnChildRequest request,
            HttpServletRequest servletRequest) {
        DemoOperatorContext operator = principalResolver.resolve(servletRequest);
        StoredRun child = manager.spawnChild(
                sid,
                rid,
                request.task(),
                request.profileId(),
                request.backgroundSummary(),
                Boolean.TRUE.equals(request.inheritContext()),
                request.outputContractId(),
                operator);
        var projection = manager.childRunProjection(child);
        return ResponseEntity.status(HttpStatus.ACCEPTED)
                .body(DemoViewMapper.childRun(child, projection.title(), projection.summary()));
    }

    /** Performs a bounded wait across selected or all child runs of an owned parent run. */
    @PostMapping("/sessions/{sid}/runs/{rid}/children/wait")
    public ChildWaitResponse waitChildren(
            @PathVariable String sid,
            @PathVariable String rid,
            @Valid @RequestBody(required = false) ChildWaitRequestBody request,
            HttpServletRequest servletRequest) {
        DemoOperatorContext operator = principalResolver.resolve(servletRequest);
        ChildWaitResult result = manager.waitChildren(
                sid,
                rid,
                request == null ? List.of() : request.childRunIds(),
                request == null || !Boolean.FALSE.equals(request.requireAll()),
                request == null || request.timeoutSeconds() == null ? 15 : request.timeoutSeconds(),
                operator);
        return new ChildWaitResponse(
                result.timedOut(),
                result.outcomes().stream().map(DemoViewMapper::childOutcome).toList());
    }

    /** Requests cooperative cancellation of one owned child run. */
    @PostMapping("/sessions/{sid}/runs/{rid}/children/{cid}/cancel")
    public ResponseEntity<ChildCancelResponse> cancelChild(
            @PathVariable String sid,
            @PathVariable String rid,
            @PathVariable String cid,
            @Valid @RequestBody(required = false) ChildCancelRequest request,
            HttpServletRequest servletRequest) {
        DemoOperatorContext operator = principalResolver.resolve(servletRequest);
        DemoRuntimeManager.CancelChildResult result = manager.cancelChild(
                sid, rid, cid, request == null ? null : request.reason(), operator);
        return ResponseEntity.accepted().body(new ChildCancelResponse(
                result.childRunId(),
                result.state(),
                result.cancelled(),
                result.newlyRequested(),
                result.terminal()));
    }

    /** Lists {@code OUTCOME_UNKNOWN} tool intents joined with real refund ledger vouchers. */
    @GetMapping("/sessions/{sid}/runs/{rid}/outcomes")
    public List<UnknownOutcomeView> unknownOutcomes(
            @PathVariable String sid,
            @PathVariable String rid,
            HttpServletRequest request) {
        DemoOperatorContext operator = principalResolver.resolve(request);
        return manager.listUnknownOutcomes(sid, rid, operator).stream()
                .map(DemoViewMapper::unknownOutcome)
                .toList();
    }

    /** Applies an explicit audited resolution to an {@code OUTCOME_UNKNOWN} tool intent. */
    @PostMapping("/sessions/{sid}/runs/{rid}/outcomes/{intentId}")
    public RunSnapshotView resolveUnknownOutcome(
            @PathVariable String sid,
            @PathVariable String rid,
            @PathVariable String intentId,
            @Valid @RequestBody ResolveOutcomeRequest request,
            HttpServletRequest servletRequest) {
        DemoOperatorContext operator = principalResolver.resolve(servletRequest);
        OutcomeDisposition disposition = parseDisposition(request.disposition());
        StoredRun updated = manager.resolveUnknownOutcome(
                sid,
                rid,
                intentId,
                request.batchId(),
                request.callIndex(),
                request.expectedRevision(),
                disposition,
                request.reason(),
                request.operationKey(),
                request.confirmedResultText(),
                operator);
        return buildSnapshot(sid, rid, updated, operator);
    }

    /** Returns the validated structured output for a run, or HTTP 204 when none exists. */
    @GetMapping("/sessions/{sid}/runs/{rid}/output")
    public ResponseEntity<StructuredOutputView> output(
            @PathVariable String sid,
            @PathVariable String rid,
            HttpServletRequest request) {
        DemoOperatorContext operator = principalResolver.resolve(request);
        StoredRun stored = manager.requireRun(sid, rid, operator);
        DemoRuntimeManager.StructuredOutputMeta meta = manager.structuredOutputMetadata(stored);
        StructuredOutputView view = DemoViewMapper.structuredOutput(
                stored, meta.strategyUsed(), meta.correctionAttempts());
        if (view == null) {
            return ResponseEntity.noContent().build();
        }
        return ResponseEntity.ok(view);
    }

    private ResponseEntity<RunAcceptedResponse> acceptRun(
            String sessionId,
            StartRunRequest request,
            List<AttachmentContent> attachments,
            DemoOperatorContext operator) {
        if (request == null) {
            throw JaException.invalidArgument("Request body is required");
        }
        if (!request.hasText() && attachments.isEmpty()) {
            throw JaException.invalidArgument("Either text or at least one file is required");
        }
        ThinkingLevel thinkingLevel = parseThinkingLevel(request.thinkingLevel());
        DemoRuntimeManager.RunSubmissionResult result = manager.startOrEnqueueRun(
                sessionId,
                request.text(),
                attachments,
                request.profileId(),
                request.outputContractId(),
                request.operationKey(),
                request.mode(),
                request.temperature(),
                request.maxTokens(),
                thinkingLevel,
                Boolean.TRUE.equals(request.drillOutcomeUnknown()),
                request.outputMode(),
                request.outputStrategy(),
                operator);
        StoredRun run = result.run();
        return ResponseEntity.status(HttpStatus.ACCEPTED).body(new RunAcceptedResponse(
                run.sessionId(),
                run.runId(),
                result.state(),
                streamEpoch(),
                DeliveryCursor.START.journalCursor(),
                result.operationKey(),
                run.profile().profileId()));
    }

    private RunSnapshotView buildSnapshot(
            String sessionId, String runId, StoredRun stored, DemoOperatorContext operator) {
        SuspensionBatch suspension = manager.openSuspension(stored).orElse(null);
        List<StoredRun> children = manager.listChildren(stored);
        var childProjections = manager.childRunProjections(children);
        List<DemoRuntimeManager.UnknownOutcomeDetail> outcomes =
                manager.listUnknownOutcomes(stored);
        DemoRuntimeManager.StructuredOutputMeta outputMeta =
                manager.structuredOutputMetadata(stored);
        DemoRuntimeManager.ContextUsageSnapshot usageSnapshot =
                manager.contextUsageSnapshot(sessionId, operator);
        return DemoViewMapper.runSnapshotWithProjections(
                stored,
                streamEpoch(),
                manager.lastCursor(stored.key()),
                suspension,
                children,
                childProjections,
                null,
                outcomes,
                manager.loopGuardNotices(stored.key()),
                manager.guardrailNotices(stored.key()),
                manager.forwardedSubRunEvents(stored.key()),
                DemoViewMapper.contextUsage(
                        usageSnapshot.usage(),
                        usageSnapshot.config(),
                        usageSnapshot.activeMessageCount(),
                        usageSnapshot.compactedMessageCount()),
                outputMeta);
    }

    /** Returns the authoritative process-wide live stream epoch from {@link AgentSseBridge}. */
    private String streamEpoch() {
        return String.valueOf(sseBridge.streamEpoch());
    }

    private static DeliveryCursor resolveCursor(String lastEventId, String afterCursor) {
        if (lastEventId != null && !lastEventId.isBlank()) {
            return EventDelivery.parseCursor(lastEventId);
        }
        if (afterCursor != null && !afterCursor.isBlank()) {
            return EventDelivery.parseCursor(afterCursor.strip());
        }
        return DeliveryCursor.START;
    }

    private static StartRunRequest parseRequest(String requestJson) {
        if (requestJson == null || requestJson.isBlank()) {
            return new StartRunRequest(
                    null, null, null, null, null, null, null, null, false, null, null);
        }
        try {
            StartRunRequest parsed = REQUEST_MAPPER.readValue(requestJson, StartRunRequest.class);
            return parsed == null
                    ? new StartRunRequest(
                            null, null, null, null, null, null, null, null, false, null, null)
                    : parsed;
        } catch (JsonProcessingException error) {
            throw JaException.invalidArgument("Malformed run request JSON");
        }
    }

    private List<AttachmentContent> readAttachments(List<MultipartFile> files) {
        if (files == null || files.isEmpty()) {
            return List.of();
        }
        List<AttachmentContent> attachments = new ArrayList<>(files.size());
        for (MultipartFile file : files) {
            if (file == null) {
                throw JaException.invalidArgument("Uploaded file is required");
            }
            String contentType = file.getContentType();
            String normalized = contentType == null ? "" : contentType.strip().toLowerCase(Locale.ROOT);
            try (InputStream input = file.getInputStream()) {
                if (normalized.startsWith("image/")) {
                    attachments.add(manager.attachmentReader().readImage(input, contentType));
                } else {
                    attachments.add(manager.attachmentReader()
                            .readDocument(input, file.getOriginalFilename(), contentType));
                }
            } catch (IOException error) {
                throw JaException.invalidAttachment("Failed to read uploaded attachment stream");
            }
        }
        return List.copyOf(attachments);
    }

    private static ThinkingLevel parseThinkingLevel(String raw) {
        if (raw == null || raw.isBlank()) {
            return null;
        }
        try {
            return ThinkingLevel.valueOf(raw.trim().toUpperCase(Locale.ROOT));
        } catch (IllegalArgumentException error) {
            throw JaException.invalidArgument("Invalid thinkingLevel: " + raw);
        }
    }

    private static OutcomeDisposition parseDisposition(String raw) {
        try {
            return OutcomeDisposition.valueOf(raw.trim().toUpperCase(Locale.ROOT));
        } catch (IllegalArgumentException error) {
            throw JaException.invalidArgument("Unsupported disposition: " + raw);
        }
    }
}
