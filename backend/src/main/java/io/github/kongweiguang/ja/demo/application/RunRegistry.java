/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.application;

import io.github.kongweiguang.ja.agent.domain.run.AgentRun;
import io.github.kongweiguang.ja.agent.domain.session.SessionBusyException;
import java.util.LinkedHashMap;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Thread-safe owner of active runs and the bounded terminal-run SSE replay cache.
 *
 * <p>The registry contains no servlet or runtime-generation state. Terminal callbacks move a run
 * atomically from the active map to the access-ordered recent cache, while disconnecting an SSE
 * client never cancels the underlying run.
 *
 * @author kongweiguang
 */
final class RunRegistry {
    private static final int RECENT_RUN_LIMIT = 100;

    private final ConcurrentHashMap<String, AgentRun> activeRuns = new ConcurrentHashMap<>();
    private final Object recentLock = new Object();
    private final LinkedHashMap<String, AgentRun> recentRuns = new LinkedHashMap<>(16, 0.75f, true);

    /** Registers a run and moves it to the bounded reconnect cache on terminal completion. */
    void register(AgentRun run) {
        activeRuns.put(run.runId(), run);
        run.result().whenComplete((ignored, error) -> {
            activeRuns.remove(run.runId(), run);
            synchronized (recentLock) {
                recentRuns.remove(run.runId());
                recentRuns.put(run.runId(), run);
                while (recentRuns.size() > RECENT_RUN_LIMIT) {
                    String eldest = recentRuns.keySet().iterator().next();
                    recentRuns.remove(eldest);
                }
            }
        });
    }

    /** Finds an active or recently completed run or throws the safe application 404 signal. */
    AgentRun require(String runId) {
        AgentRun active = activeRuns.get(runId);
        if (active != null) {
            return active;
        }
        synchronized (recentLock) {
            AgentRun recent = recentRuns.get(runId);
            if (recent != null) {
                return recent;
            }
        }
        throw new DemoNotFoundException("Run not found: " + runId);
    }

    /** Returns an active run or rejects steering against an idle/completed session. */
    AgentRun requireActive(String runId) {
        AgentRun run = require(runId);
        AgentRun active = activeRuns.get(run.runId());
        if (active != run || run.state().isTerminal()) {
            throw new SessionBusyException(run.sessionId());
        }
        return run;
    }

    /** Returns the active run id for a session, or null when the session is idle. */
    String activeRunId(String sessionId) {
        return activeRuns.values().stream()
                .filter(run -> run.sessionId().equals(sessionId) && !run.state().isTerminal())
                .map(AgentRun::runId)
                .findFirst()
                .orElse(null);
    }

    /** Returns the number of accepted runs which have not reached a terminal state. */
    int activeCount() {
        return (int) activeRuns.values().stream()
                .filter(run -> !run.state().isTerminal())
                .count();
    }

    /** Rejects configuration changes while any accepted run is unfinished. */
    void ensureNoActiveRuns() {
        activeRuns.values().stream()
                .filter(run -> !run.state().isTerminal())
                .findFirst()
                .ifPresent(run -> {
                    throw new SessionBusyException(run.sessionId());
                });
    }

    /** Evicts only terminal replay entries belonging to a deleted session. */
    void removeSession(String sessionId) {
        synchronized (recentLock) {
            recentRuns.entrySet().removeIf(entry -> sessionId.equals(entry.getValue().sessionId()));
        }
    }

    /** Requests cooperative cancellation for every active run during application shutdown. */
    void abortAll(String reason) {
        activeRuns.values().forEach(run -> run.abort(reason));
    }

    /** Releases all registry references after the owning runtime has been closed. */
    void clear() {
        activeRuns.clear();
        synchronized (recentLock) {
            recentRuns.clear();
        }
    }
}
