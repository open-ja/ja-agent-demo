/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.interfaces.web;

import io.github.kongweiguang.ja.agent.application.AgentSession;
import io.github.kongweiguang.ja.agent.domain.approval.ApprovalStatus;
import io.github.kongweiguang.ja.agent.domain.context.CompactionRequest;
import io.github.kongweiguang.ja.agent.domain.context.CompactionResult;
import io.github.kongweiguang.ja.agent.domain.context.CompactionTrigger;
import io.github.kongweiguang.ja.agent.domain.session.SessionKey;
import io.github.kongweiguang.ja.agent.domain.session.SessionSnapshot;
import io.github.kongweiguang.ja.agent.domain.session.StoredRun;
import io.github.kongweiguang.ja.demo.application.DemoNotFoundException;
import io.github.kongweiguang.ja.demo.application.DemoObservabilityService;
import io.github.kongweiguang.ja.demo.application.DemoOperatorContext;
import io.github.kongweiguang.ja.demo.application.DemoRuntimeManager;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.BranchRequest;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ChildRunView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.CompactRequest;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.CompactResponse;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.CreateSessionRequest;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.OperationLookupResponse;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.RenameSessionRequest;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.SessionContextView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.SessionDetail;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.SessionSummary;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.StructuredOutputView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.TreeResponse;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.Valid;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PatchMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

/**
 * REST adapter for durable sessions, active-path details, tree branches, and compaction.
 *
 * <p>Every session-scoped read and mutation derives its full {@link SessionKey} from the same
 * resolved operator used by run, approval, attachment, SSE, output, and child-run adapters.
 *
 * @author kongweiguang
 */
@RestController
@RequestMapping("/api/v1/sessions")
public class DemoSessionController {
    private final DemoRuntimeManager manager;
    private final DemoOperatorPrincipalResolver principalResolver;
    private final DemoStreamEpochResolver epochResolver;
    private final DemoObservabilityService observabilityService;

    /** Creates the session controller with shared runtime, ownership, and epoch boundaries. */
    public DemoSessionController(
            DemoRuntimeManager manager,
            DemoOperatorPrincipalResolver principalResolver,
            DemoStreamEpochResolver epochResolver) {
        this(manager, principalResolver, epochResolver, (DemoObservabilityService) null);
    }

    /** Creates the session controller with optional observability recording for manual compactions. */
    @org.springframework.beans.factory.annotation.Autowired
    public DemoSessionController(
            DemoRuntimeManager manager,
            DemoOperatorPrincipalResolver principalResolver,
            DemoStreamEpochResolver epochResolver,
            org.springframework.beans.factory.ObjectProvider<DemoObservabilityService> observabilityProvider) {
        this(
                manager,
                principalResolver,
                epochResolver,
                observabilityProvider == null ? null : observabilityProvider.getIfAvailable());
    }

    /** Creates the session controller with explicit observability recording. */
    public DemoSessionController(
            DemoRuntimeManager manager,
            DemoOperatorPrincipalResolver principalResolver,
            DemoStreamEpochResolver epochResolver,
            DemoObservabilityService observabilityService) {
        this.manager = manager;
        this.principalResolver = principalResolver;
        this.epochResolver = epochResolver;
        this.observabilityService = observabilityService;
    }

    /** Lists only durable session summaries in the caller's ownership partition. */
    @GetMapping
    public List<SessionSummary> sessions(HttpServletRequest request) {
        DemoOperatorContext operator = principalResolver.resolve(request);
        return manager.listSessions(operator).stream()
                .map(SessionSnapshot::sessionId)
                .map(sessionId -> manager.session(sessionId, operator))
                .map(session -> summary(session, operator))
                .toList();
    }

    /** Creates a session and returns its initial version-zero summary. */
    @PostMapping
    public ResponseEntity<SessionSummary> create(
            @Valid @RequestBody(required = false) CreateSessionRequest request,
            HttpServletRequest servletRequest) {
        DemoOperatorContext operator = principalResolver.resolve(servletRequest);
        SessionSnapshot created = manager.createSession(
                request == null ? null : request.title(), operator);
        AgentSession session = manager.session(created.sessionId(), operator);
        return ResponseEntity.status(HttpStatus.CREATED).body(summary(session, operator));
    }

    /** Renames a session through the optimistic-version application boundary. */
    @PatchMapping("/{sessionId}")
    public SessionSummary rename(
            @PathVariable String sessionId,
            @Valid @RequestBody RenameSessionRequest request,
            HttpServletRequest servletRequest) {
        if (request == null) {
            throw new IllegalArgumentException("Request body is required");
        }
        DemoOperatorContext operator = principalResolver.resolve(servletRequest);
        manager.renameSession(sessionId, request.title(), operator);
        return summary(manager.session(sessionId, operator), operator);
    }

    /** Deletes an idle session and all of its durable entries. */
    @DeleteMapping("/{sessionId}")
    public ResponseEntity<Void> delete(
            @PathVariable String sessionId, HttpServletRequest request) {
        manager.deleteSession(sessionId, principalResolver.resolve(request));
        return ResponseEntity.noContent().build();
    }

    /** Returns the current active root-to-tip conversation path with recovery projections. */
    @GetMapping("/{sessionId}")
    public SessionDetail detail(
            @PathVariable String sessionId, HttpServletRequest request) {
        return renderDetail(sessionId, principalResolver.resolve(request));
    }

    /** Resolves one exact durable operation key without adopting an unrelated active run. */
    @GetMapping("/{sessionId}/operations/{operationKey}")
    public OperationLookupResponse operation(
            @PathVariable String sessionId,
            @PathVariable String operationKey,
            HttpServletRequest request) {
        DemoOperatorContext operator = principalResolver.resolve(request);
        SessionKey key = operator.sessionKey(sessionId);
        StoredRun stored = manager.findOperation(key, operationKey)
                .orElseThrow(() -> new DemoNotFoundException(
                        "Operation not found: " + operationKey));
        return new OperationLookupResponse(
                operationKey,
                stored.runId(),
                stored.state().name(),
                epochResolver.epochFor(stored.runId()));
    }

    /** Returns all branches, including nodes outside the current tip. */
    @GetMapping("/{sessionId}/tree")
    public TreeResponse tree(
            @PathVariable String sessionId, HttpServletRequest request) {
        DemoOperatorContext operator = principalResolver.resolve(request);
        return DemoViewMapper.tree(manager.session(sessionId, operator));
    }

    /** Switches the tip to an existing entry without deleting any historical branch. */
    @PostMapping("/{sessionId}/branch")
    public SessionDetail branch(
            @PathVariable String sessionId,
            @Valid @RequestBody BranchRequest request,
            HttpServletRequest servletRequest) {
        if (request == null) {
            throw new IllegalArgumentException("Request body is required");
        }
        DemoOperatorContext operator = principalResolver.resolve(servletRequest);
        manager.branch(sessionId, request.targetEntryId(), operator);
        return renderDetail(sessionId, operator);
    }

    /** Returns live context-window token accounting and active vs compacted message counts. */
    @GetMapping("/{sessionId}/context")
    public SessionContextView context(
            @PathVariable String sessionId, HttpServletRequest request) {
        DemoOperatorContext operator = principalResolver.resolve(request);
        AgentSession session = manager.session(sessionId, operator);
        return DemoViewMapper.sessionContext(session, manager.currentConfig());
    }

    /** Manually compacts an idle session with optional custom focus instructions. */
    @PostMapping("/{sessionId}/compact")
    public CompactResponse compact(
            @PathVariable String sessionId,
            @Valid @RequestBody(required = false) CompactRequest body,
            HttpServletRequest request) {
        DemoOperatorContext operator = principalResolver.resolve(request);
        CompactionRequest compactionRequest = body == null
                ? CompactionRequest.manual()
                : new CompactionRequest(
                        CompactionTrigger.MANUAL, body.customInstructions(), body.operationKey());
        CompactionResult result = manager.session(sessionId, operator).compact(compactionRequest);
        if (observabilityService != null) {
            observabilityService.recordManualCompaction(result);
        }
        return DemoViewMapper.compactionResult(result, compactionRequest.trigger().name());
    }

    /** Projects one session summary including run state and only genuinely pending approvals. */
    private SessionSummary summary(AgentSession session, DemoOperatorContext operator) {
        String sessionId = session.sessionId();
        int pendingApprovalCount = manager.approvalBatch(session.key())
                .map(snapshot -> pendingApprovalCount(snapshot.view()))
                .orElse(0);
        var runSnapshot = manager.sessionRunSnapshot(sessionId, operator);
        return DemoViewMapper.summary(
                session,
                runSnapshot.activeRunId(),
                runSnapshot.suspendedRunId(),
                runSnapshot.runState(),
                pendingApprovalCount);
    }

    /** Counts only PENDING items; approved, denied, expired, and cancelled items never inflate badges. */
    static int pendingApprovalCount(
            io.github.kongweiguang.ja.agent.domain.approval.ApprovalBatchView batch) {
        if (batch == null) {
            return 0;
        }
        return (int) batch.approvals().stream()
                .filter(item -> item.status() == ApprovalStatus.PENDING)
                .count();
    }

    /** Projects one detail with durable structured messages, epoch, operation key, and children. */
    private SessionDetail renderDetail(String sessionId, DemoOperatorContext operator) {
        SessionKey key = operator.sessionKey(sessionId);
        AgentSession session = manager.session(key);
        DemoRuntimeManager.ApprovalBatchSnapshot approval = manager.approvalBatch(key).orElse(null);
        DemoApiModels.ApprovalBatchView pendingApproval = approval == null
                ? null
                : DemoViewMapper.approvalBatch(approval.view(), approval.state());
        var runSnapshot = manager.sessionRunSnapshot(sessionId, operator);
        List<ChildRunView> children = manager.listSessionChildren(sessionId, operator).stream()
                .map(item -> DemoViewMapper.childRun(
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
        Map<String, StructuredOutputView> structuredOutputs = new LinkedHashMap<>();
        manager.structuredOutputs(sessionId, operator).forEach((entryId, snapshot) ->
                structuredOutputs.put(entryId, DemoViewMapper.structuredOutput(snapshot)));
        return DemoViewMapper.detail(
                session,
                runSnapshot.activeRunId(),
                runSnapshot.suspendedRunId(),
                runSnapshot.runState(),
                pendingApproval,
                children,
                structuredOutputs,
                epochResolver.epochFor(runSnapshot.recoveryRunId()),
                runSnapshot.activeOperationKey(),
                runSnapshot.eligibleParentRunId(),
                runSnapshot.hasRuns());
    }
}
