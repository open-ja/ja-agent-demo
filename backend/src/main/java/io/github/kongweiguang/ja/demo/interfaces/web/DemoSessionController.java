/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.interfaces.web;

import io.github.kongweiguang.ja.agent.AgentSession;
import io.github.kongweiguang.ja.agent.context.CompactionOutcome;
import io.github.kongweiguang.ja.agent.context.CompactionRequest;
import io.github.kongweiguang.ja.agent.context.CompactionTrigger;
import io.github.kongweiguang.ja.agent.session.SessionKey;
import io.github.kongweiguang.ja.agent.session.SessionReadView;
import io.github.kongweiguang.ja.agent.session.SessionSnapshot;
import io.github.kongweiguang.ja.agent.store.StoredRun;
import io.github.kongweiguang.ja.agent.suspension.ItemState;
import io.github.kongweiguang.ja.agent.suspension.SuspensionBatch;
import io.github.kongweiguang.ja.demo.application.DemoNotFoundException;
import io.github.kongweiguang.ja.demo.application.DemoObservabilityService;
import io.github.kongweiguang.ja.demo.application.DemoOperatorContext;
import io.github.kongweiguang.ja.demo.application.DemoRunStateProjector;
import io.github.kongweiguang.ja.demo.application.DemoRuntimeManager;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.BranchRequest;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.CompactRequest;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.CompactResponse;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ContextUsageView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.CreateSessionRequest;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.OperationLookupResponse;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.RenameSessionRequest;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.SessionDetail;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.SessionSummary;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.StructuredOutputView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.TreeResponse;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.Valid;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Autowired;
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
 * REST adapter for durable Ja 1.0 sessions, active-path views, tree branching, and compaction.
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

    /** Creates the session controller with optional observability recording. */
    @Autowired
    public DemoSessionController(
            DemoRuntimeManager manager,
            DemoOperatorPrincipalResolver principalResolver,
            DemoStreamEpochResolver epochResolver,
            ObjectProvider<DemoObservabilityService> observabilityProvider) {
        this(
                manager,
                principalResolver,
                epochResolver,
                observabilityProvider == null ? null : observabilityProvider.getIfAvailable());
    }

    /** Creates the session controller with explicit dependencies for unit testing. */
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

    /** Lists durable session summaries owned by the resolved operator. */
    @GetMapping
    public List<SessionSummary> sessions(HttpServletRequest request) {
        DemoOperatorContext operator = principalResolver.resolve(request);
        return manager.listSessions(operator).stream()
                .map(snapshot -> summary(snapshot.key()))
                .toList();
    }

    /** Creates a durable session inside the resolved operator's partition. */
    @PostMapping
    public ResponseEntity<SessionSummary> create(
            @Valid @RequestBody(required = false) CreateSessionRequest request,
            HttpServletRequest servletRequest) {
        DemoOperatorContext operator = principalResolver.resolve(servletRequest);
        SessionSnapshot created = manager.createSession(
                request == null ? null : request.title(), operator);
        return ResponseEntity.status(HttpStatus.CREATED).body(summary(created.key()));
    }

    /** Renames an owned session via optimistic metadata CAS. */
    @PatchMapping("/{sessionId}")
    public SessionSummary rename(
            @PathVariable String sessionId,
            @Valid @RequestBody RenameSessionRequest request,
            HttpServletRequest servletRequest) {
        DemoOperatorContext operator = principalResolver.resolve(servletRequest);
        SessionSnapshot updated = manager.renameSession(sessionId, request.title(), operator);
        return summary(updated.key());
    }

    /** Permanently deletes an idle session owned by the caller. */
    @DeleteMapping("/{sessionId}")
    public ResponseEntity<Void> delete(
            @PathVariable String sessionId, HttpServletRequest request) {
        manager.deleteSession(sessionId, principalResolver.resolve(request));
        return ResponseEntity.noContent().build();
    }

    /** Returns the active conversation path and authoritative run/suspension state. */
    @GetMapping("/{sessionId}")
    public SessionDetail detail(@PathVariable String sessionId, HttpServletRequest request) {
        return renderDetail(sessionId, principalResolver.resolve(request));
    }

    /** Returns the planner-calibrated context window usage for an owned session. */
    @GetMapping("/{sessionId}/context")
    public ContextUsageView context(@PathVariable String sessionId, HttpServletRequest request) {
        DemoRuntimeManager.ContextUsageSnapshot snapshot =
                manager.contextUsageSnapshot(sessionId, principalResolver.resolve(request));
        return DemoViewMapper.contextUsage(
                snapshot.usage(),
                snapshot.config(),
                snapshot.activeMessageCount(),
                snapshot.compactedMessageCount());
    }

    /** Resolves one durable operation key inside the caller's session partition. */
    @GetMapping("/{sessionId}/operations/{operationKey}")
    public OperationLookupResponse operation(
            @PathVariable String sessionId,
            @PathVariable String operationKey,
            HttpServletRequest request) {
        DemoOperatorContext operator = principalResolver.resolve(request);
        SessionKey key = operator.sessionKey(sessionId);
        StoredRun stored = manager.findOperation(key, operationKey)
                .orElseThrow(() -> new DemoNotFoundException("Operation not found: " + operationKey));
        return new OperationLookupResponse(
                operationKey,
                stored.runId(),
                DemoRunStateProjector.effectiveRunState(stored),
                epochResolver.epochFor(stored.runId()));
    }

    /** Returns all tree nodes including inactive branches. */
    @GetMapping("/{sessionId}/tree")
    public TreeResponse tree(@PathVariable String sessionId, HttpServletRequest request) {
        DemoOperatorContext operator = principalResolver.resolve(request);
        return DemoViewMapper.tree(manager.session(sessionId, operator));
    }

    /** Switches the session's active tip to an existing entry without deleting history. */
    @PostMapping("/{sessionId}/branch")
    public SessionDetail branch(
            @PathVariable String sessionId,
            @Valid @RequestBody BranchRequest request,
            HttpServletRequest servletRequest) {
        DemoOperatorContext operator = principalResolver.resolve(servletRequest);
        manager.branch(sessionId, request.targetEntryId(), operator);
        return renderDetail(sessionId, operator);
    }

    /** Manually compacts an idle session through the unified {@link CompactionOutcome} API. */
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
        CompactionOutcome outcome = manager.session(sessionId, operator).compact(compactionRequest);
        if (observabilityService != null) {
            observabilityService.recordManualCompaction(outcome, compactionRequest.trigger().name());
        }
        return DemoViewMapper.compactionOutcome(outcome, compactionRequest.trigger().name());
    }

    private SessionSummary summary(SessionKey key) {
        SessionReadView readView = manager.store().readActive(key);
        List<StoredRun> runs = manager.store().listRuns(key);
        StoredRun latestRun = runs.isEmpty() ? null : runs.getLast();
        int pendingCount = manager.openSuspensionForRuns(runs)
                .map(DemoSessionController::pendingSuspensionCount)
                .orElse(0);
        return DemoViewMapper.summary(readView, latestRun, pendingCount);
    }

    private static int pendingSuspensionCount(SuspensionBatch batch) {
        if (batch == null) {
            return 0;
        }
        return (int) batch.items().stream()
                .filter(item -> item.state() == ItemState.PENDING)
                .count();
    }

    private SessionDetail renderDetail(String sessionId, DemoOperatorContext operator) {
        AgentSession session = manager.session(sessionId, operator);
        SessionKey key = session.key();
        List<StoredRun> runs = manager.store().listRuns(key);
        StoredRun latestRun = runs.isEmpty() ? null : runs.getLast();
        SuspensionBatch suspension = manager.openSuspensionForRuns(runs).orElse(null);
        List<StoredRun> children = manager.listSessionChildren(runs);
        var childProjections = manager.childRunProjections(children);
        Map<String, StructuredOutputView> structuredOutputs = new LinkedHashMap<>();
        for (StoredRun run : runs) {
            if (run.terminalResultJson() != null && run.finalEntryId() != null) {
                DemoRuntimeManager.StructuredOutputMeta meta = manager.structuredOutputMetadata(run);
                StructuredOutputView output = DemoViewMapper.structuredOutput(
                        run, meta.strategyUsed(), meta.correctionAttempts());
                if (output != null) {
                    structuredOutputs.put(run.finalEntryId(), output);
                }
            }
        }
        String streamEpoch = latestRun == null ? null : epochResolver.epochFor(latestRun.runId());
        String eligibleParentRunId = manager.eligibleParentRunId(runs).orElse(null);
        String defaultChildProfileId = manager.defaultChildProfileId(runs, eligibleParentRunId);
        String childDelegationDisabledReason =
                manager.childDelegationDisabledReason(runs, eligibleParentRunId);
        return DemoViewMapper.detailWithProjections(
                session, latestRun, suspension, children, childProjections, null,
                structuredOutputs, streamEpoch, eligibleParentRunId, !runs.isEmpty(),
                defaultChildProfileId, childDelegationDisabledReason);
    }
}
