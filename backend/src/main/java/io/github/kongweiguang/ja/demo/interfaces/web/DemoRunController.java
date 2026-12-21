/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.interfaces.web;

import com.fasterxml.jackson.core.JsonGenerator;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.JsonSerializer;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.SerializerProvider;
import com.fasterxml.jackson.databind.module.SimpleModule;
import com.fasterxml.jackson.databind.node.ObjectNode;
import io.github.kongweiguang.ja.agent.domain.run.AgentRun;
import io.github.kongweiguang.ja.agent.domain.session.SessionKey;
import io.github.kongweiguang.ja.ai.domain.error.JaException;
import io.github.kongweiguang.ja.ai.domain.model.AttachmentContent;
import io.github.kongweiguang.ja.demo.application.DemoOperatorContext;
import io.github.kongweiguang.ja.demo.application.DemoRuntimeManager;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.AbortRequest;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.AbortResponse;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.QueueResponse;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.RunAccepted;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.RunRequest;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.TextRequest;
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
 * Two-step run acceptance, multipart multimodal upload, reconnectable SSE, steering, and abort.
 *
 * @author kongweiguang
 */
@RestController
@RequestMapping("/api/v1")
public class DemoRunController {
    private static final Duration SSE_TIMEOUT = Duration.ofMinutes(30);
    private static final int MAX_TEXT_LENGTH = 20_000;
    private static final int MAX_OPERATION_KEY_LENGTH = 256;
    private static final int MAX_CONTRACT_ID_LENGTH = 128;
    private static final int MAX_STRATEGY_LENGTH = 32;
    private static final String STREAM_EPOCH_HEADER = "X-Ja-Stream-Epoch";
    private static final ObjectMapper REQUEST_MAPPER = new ObjectMapper()
            .configure(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES, false);
    private static final ObjectMapper PLAIN_MAPPER = new ObjectMapper();

    private final DemoRuntimeManager manager;
    private final AgentSseBridge sseBridge;
    private final DemoOperatorPrincipalResolver principalResolver;
    private final DemoStreamEpochResolver epochResolver;

    /** Creates the run controller with shared ownership, epoch, and reconnectable SSE boundaries. */
    public DemoRunController(
            DemoRuntimeManager manager,
            AgentSseBridge sseBridge,
            DemoOperatorPrincipalResolver principalResolver,
            DemoStreamEpochResolver epochResolver) {
        this.manager = manager;
        this.sseBridge = sseBridge;
        this.principalResolver = principalResolver;
        this.epochResolver = epochResolver;
    }

    /** Accepts a JSON prompt and returns its run handle before background execution finishes. */
    @PostMapping(value = "/sessions/{sessionId}/runs", consumes = MediaType.APPLICATION_JSON_VALUE)
    public ResponseEntity<RunAccepted> start(
            @PathVariable String sessionId,
            @Valid @RequestBody RunRequest request,
            HttpServletRequest servletRequest) {
        validateRequest(request);
        requirePrompt(request, List.of());
        DemoOperatorContext operator = principalResolver.resolve(servletRequest);
        AgentRun run = manager.startRun(
                sessionId,
                request.text(),
                List.of(),
                request.operationKey(),
                request.outputContractId(),
                request.outputStrategy(),
                operator);
        return accepted(run);
    }

    /** Accepts a multipart run with optional JSON request part and validated attachment files. */
    @PostMapping(
            value = "/sessions/{sessionId}/runs",
            consumes = MediaType.MULTIPART_FORM_DATA_VALUE)
    public ResponseEntity<RunAccepted> startMultipart(
            @PathVariable String sessionId,
            @RequestPart(value = "request", required = false) String requestJson,
            @RequestPart(value = "files", required = false) List<MultipartFile> files,
            HttpServletRequest servletRequest) {
        RunRequest request = parseRequest(requestJson);
        validateRequest(request);
        List<AttachmentContent> attachments = readAttachments(files);
        requirePrompt(request, attachments);
        DemoOperatorContext operator = principalResolver.resolve(servletRequest);
        AgentRun run = manager.startRun(
                sessionId,
                request.text(),
                attachments,
                request.operationKey(),
                request.outputContractId(),
                request.outputStrategy(),
                operator);
        return accepted(run);
    }

    /**
     * Delegates replay and live subscription to the Starter bridge with one authoritative epoch.
     *
     * <p>The mapper preserves a native epoch when present and otherwise injects the run epoch. It
     * also restores approval batch ids and durable batch state missing from the Starter's flat DTO.
     */
    @GetMapping(value = "/runs/{runId}/events", produces = MediaType.TEXT_EVENT_STREAM_VALUE)
    public SseEmitter events(
            @PathVariable String runId,
            @RequestHeader(value = "Last-Event-ID", required = false) String lastEventId,
            @RequestParam(value = "afterSequence", required = false) String afterSequence,
            HttpServletResponse response,
            HttpServletRequest request) {
        long after = afterSequence(lastEventId, afterSequence);
        DemoOperatorContext operator = principalResolver.resolve(request);
        AgentRun run = manager.requireRun(runId, operator);
        SessionKey key = operator.sessionKey(run.sessionId());
        String streamEpoch = epochResolver.epochFor(runId);
        response.setHeader(STREAM_EPOCH_HEADER, streamEpoch);
        return sseBridge.bridge(
                run, after, SSE_TIMEOUT,
                createSseMapper(manager, key, runId, streamEpoch), true);
    }

    /** Queues an inner-loop steering message for an active run. */
    @PostMapping("/runs/{runId}/steer")
    public ResponseEntity<QueueResponse> steer(
            @PathVariable String runId,
            @Valid @RequestBody TextRequest request,
            HttpServletRequest servletRequest) {
        manager.steer(runId, text(request), principalResolver.resolve(servletRequest));
        return ResponseEntity.accepted().body(new QueueResponse(true, "steer"));
    }

    /** Queues an outer-loop follow-up message for an active run. */
    @PostMapping("/runs/{runId}/follow-up")
    public ResponseEntity<QueueResponse> followUp(
            @PathVariable String runId,
            @Valid @RequestBody TextRequest request,
            HttpServletRequest servletRequest) {
        manager.followUp(runId, text(request), principalResolver.resolve(servletRequest));
        return ResponseEntity.accepted().body(new QueueResponse(true, "followUp"));
    }

    /** Requests cooperative cancellation without waiting for the terminal SSE event. */
    @PostMapping("/runs/{runId}/abort")
    public ResponseEntity<AbortResponse> abort(
            @PathVariable String runId,
            @Valid @RequestBody(required = false) AbortRequest request,
            HttpServletRequest servletRequest) {
        manager.abort(
                runId, request == null ? null : request.reason(),
                principalResolver.resolve(servletRequest));
        return ResponseEntity.accepted().body(new AbortResponse(true));
    }

    /** Wraps one accepted run with the current server stream epoch. */
    private ResponseEntity<RunAccepted> accepted(AgentRun run) {
        return ResponseEntity.status(HttpStatus.ACCEPTED)
                .body(new RunAccepted(
                        run.runId(), run.sessionId(), run.state().name(),
                        epochResolver.epochFor(run.runId())));
    }

    /** Parses an optional multipart JSON request part without trusting its content. */
    private static RunRequest parseRequest(String requestJson) {
        if (requestJson == null || requestJson.isBlank()) {
            return new RunRequest(null, null, null, null);
        }
        try {
            RunRequest parsed = REQUEST_MAPPER.readValue(requestJson, RunRequest.class);
            return parsed == null ? new RunRequest(null, null, null, null) : parsed;
        } catch (JsonProcessingException error) {
            throw new IllegalArgumentException("Malformed run request JSON", error);
        }
    }

    /** Enforces the same size bounds as the frozen DTO annotations for parsed multipart JSON. */
    private static void validateRequest(RunRequest request) {
        if (request == null) {
            throw new IllegalArgumentException("Request body is required");
        }
        requireMaxLength(request.text(), MAX_TEXT_LENGTH, "text");
        requireMaxLength(request.operationKey(), MAX_OPERATION_KEY_LENGTH, "operationKey");
        requireMaxLength(request.outputContractId(), MAX_CONTRACT_ID_LENGTH, "outputContractId");
        requireMaxLength(request.outputStrategy(), MAX_STRATEGY_LENGTH, "outputStrategy");
    }

    /** Rejects requests that carry neither visible text nor a validated attachment. */
    private static void requirePrompt(RunRequest request, List<AttachmentContent> attachments) {
        if (!request.hasText() && attachments.isEmpty()) {
            throw new IllegalArgumentException("Either text or at least one file is required");
        }
    }

    /** Reads every uploaded file through the bounded framework attachment reader. */
    private List<AttachmentContent> readAttachments(List<MultipartFile> files) {
        if (files == null || files.isEmpty()) {
            return List.of();
        }
        List<AttachmentContent> attachments = new ArrayList<>(files.size());
        for (MultipartFile file : files) {
            if (file == null) {
                throw new IllegalArgumentException("Uploaded file is required");
            }
            attachments.add(readAttachment(file));
        }
        return List.copyOf(attachments);
    }

    /** Validates one upload as image or document and always closes its servlet input stream. */
    private AttachmentContent readAttachment(MultipartFile file) {
        String contentType = file.getContentType();
        String normalized = contentType == null
                ? ""
                : contentType.strip().toLowerCase(Locale.ROOT);
        try (InputStream input = file.getInputStream()) {
            if (normalized.startsWith("image/")) {
                return manager.attachmentReader().readImage(input, contentType);
            }
            return manager.attachmentReader()
                    .readDocument(input, file.getOriginalFilename(), contentType);
        } catch (IOException error) {
            throw JaException.invalidAttachment("Failed to read uploaded attachment stream");
        }
    }

    /** Validates a nullable string length against the frozen transport constraint. */
    private static void requireMaxLength(String value, int maximum, String field) {
        if (value != null && value.length() > maximum) {
            throw new IllegalArgumentException(
                    field + ": size must be between 0 and " + maximum);
        }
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

    /** Builds the per-run SSE mapper with epoch and approval-contract enrichment. */
    static ObjectMapper createSseMapper(
            DemoRuntimeManager manager, SessionKey key, String runId, String streamEpoch) {
        ObjectMapper mapper = new ObjectMapper();
        SimpleModule module = new SimpleModule();
        module.addSerializer(ObjectNode.class, new JsonSerializer<>() {
            @Override
            public void serialize(
                    ObjectNode value, JsonGenerator generator, SerializerProvider serializers)
                    throws IOException {
                ObjectNode enriched = value.deepCopy();
                if (streamEpoch != null && !enriched.has("streamEpoch")) {
                    enriched.put("streamEpoch", streamEpoch);
                }
                if (enriched.has("batch") || enriched.has("approval")) {
                    DemoRuntimeManager.ApprovalBatchSnapshot snapshot =
                            manager.approvalBatchForRun(key, runId).orElse(null);
                    String batchId = snapshot == null
                            ? textField(enriched, "batchId")
                            : snapshot.view().batchId();
                    String state = snapshot == null ? null : snapshot.state().name();
                    enrichApprovalNodes(enriched, batchId, state);
                }
                // A separate plain mapper avoids recursively invoking this ObjectNode serializer.
                generator.writeRawValue(PLAIN_MAPPER.writeValueAsString(enriched));
            }
        });
        mapper.registerModule(module);
        return mapper;
    }

    /** Recursively restores batchId on approval items and state on approval batch objects. */
    private static void enrichApprovalNodes(
            JsonNode node, String inheritedBatchId, String inheritedState) {
        if (node instanceof ObjectNode object) {
            boolean batch = object.has("batchId")
                    && object.path("approvals").isArray();
            String batchId = textField(object, "batchId");
            if (batchId == null) {
                batchId = inheritedBatchId;
            }
            String state = inheritedState;
            if (batch) {
                String ownState = textField(object, "state");
                if (ownState != null) {
                    state = ownState;
                }
                if (state == null) {
                    state = deriveBatchState(object);
                }
                if (!object.has("state")) {
                    object.put("state", state);
                }
            }
            boolean approvalItem = object.has("approvalId")
                    && object.has("toolCallId")
                    && object.has("status");
            if (approvalItem && !object.has("batchId") && batchId != null) {
                object.put("batchId", batchId);
            }
            var fields = object.fields();
            while (fields.hasNext()) {
                var field = fields.next();
                enrichApprovalNodes(field.getValue(), batchId, state);
            }
            return;
        }
        if (node.isArray()) {
            for (JsonNode item : node) {
                enrichApprovalNodes(item, inheritedBatchId, inheritedState);
            }
        }
    }

    /** Derives only an open fallback state when no durable snapshot is available for legacy replay. */
    private static String deriveBatchState(ObjectNode batch) {
        for (JsonNode approval : batch.path("approvals")) {
            if ("PENDING".equals(textField(approval, "status"))) {
                return "WAITING";
            }
        }
        return "READY";
    }

    /** Reads one nullable text field from a Jackson tree. */
    private static String textField(JsonNode node, String field) {
        JsonNode value = node.get(field);
        return value != null && value.isTextual() ? value.textValue() : null;
    }
}
