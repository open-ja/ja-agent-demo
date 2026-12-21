/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.interfaces.web;

import io.github.kongweiguang.ja.agent.application.AgentSession;
import io.github.kongweiguang.ja.agent.domain.session.SessionSnapshot;
import io.github.kongweiguang.ja.demo.application.DemoRuntimeManager;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.BranchRequest;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.CompactResponse;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.CreateSessionRequest;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.RenameSessionRequest;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.SessionDetail;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.SessionSummary;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.TreeResponse;
import jakarta.validation.Valid;
import java.util.List;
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
 * @author kongweiguang
 */
@RestController
@RequestMapping("/api/v1/sessions")
public class DemoSessionController {
    private final DemoRuntimeManager manager;

    /** Creates the session controller with the shared runtime coordinator. */
    public DemoSessionController(DemoRuntimeManager manager) {
        this.manager = manager;
    }

    /** Lists durable session summaries in the default demo partition. */
    @GetMapping
    public List<SessionSummary> sessions() {
        return manager.listSessions().stream()
                .map(SessionSnapshot::sessionId)
                .map(manager::session)
                .map(session -> DemoViewMapper.summary(session, manager.activeRunId(session.sessionId())))
                .toList();
    }

    /** Creates a session and returns its initial version-zero summary. */
    @PostMapping
    public ResponseEntity<SessionSummary> create(
            @Valid @RequestBody(required = false) CreateSessionRequest request) {
        SessionSnapshot created = manager.createSession(request == null ? null : request.title());
        AgentSession session = manager.session(created.sessionId());
        return ResponseEntity.status(HttpStatus.CREATED)
                .body(DemoViewMapper.summary(session, null));
    }

    /** Renames a session through the optimistic-version application boundary. */
    @PatchMapping("/{sessionId}")
    public SessionSummary rename(
            @PathVariable String sessionId, @Valid @RequestBody RenameSessionRequest request) {
        if (request == null) {
            throw new IllegalArgumentException("Request body is required");
        }
        manager.renameSession(sessionId, request.title());
        AgentSession session = manager.session(sessionId);
        return DemoViewMapper.summary(session, manager.activeRunId(sessionId));
    }

    /** Deletes an idle session and all of its durable entries. */
    @DeleteMapping("/{sessionId}")
    public ResponseEntity<Void> delete(@PathVariable String sessionId) {
        manager.deleteSession(sessionId);
        return ResponseEntity.noContent().build();
    }

    /** Returns the current active root-to-tip conversation path. */
    @GetMapping("/{sessionId}")
    public SessionDetail detail(@PathVariable String sessionId) {
        AgentSession session = manager.session(sessionId);
        return DemoViewMapper.detail(session, manager.activeRunId(sessionId));
    }

    /** Returns all branches, including nodes outside the current tip. */
    @GetMapping("/{sessionId}/tree")
    public TreeResponse tree(@PathVariable String sessionId) {
        return DemoViewMapper.tree(manager.session(sessionId));
    }

    /** Switches the tip to an existing entry without deleting any historical branch. */
    @PostMapping("/{sessionId}/branch")
    public SessionDetail branch(
            @PathVariable String sessionId, @Valid @RequestBody BranchRequest request) {
        if (request == null) {
            throw new IllegalArgumentException("Request body is required");
        }
        manager.branch(sessionId, request.targetEntryId());
        AgentSession session = manager.session(sessionId);
        return DemoViewMapper.detail(session, manager.activeRunId(sessionId));
    }

    /** Manually compacts an idle session when a safe older-turn boundary exists. */
    @PostMapping("/{sessionId}/compact")
    public CompactResponse compact(@PathVariable String sessionId) {
        return DemoViewMapper.compactionResult(manager.session(sessionId).compact());
    }
}
