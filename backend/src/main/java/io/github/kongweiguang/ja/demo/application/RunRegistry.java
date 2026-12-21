/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.application;

import io.github.kongweiguang.ja.agent.domain.run.AgentRun;
import io.github.kongweiguang.ja.agent.domain.run.RunState;
import io.github.kongweiguang.ja.agent.domain.session.SessionBusyException;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;

/**
 * Thread-safe owner of executing runs, approval-suspended runs, and bounded terminal replay entries.
 *
 * <p>The registry classifies every live handle by its current {@link RunState}: runs which released
 * their execution slot for human approval stay queryable and abortable in the suspended partition,
 * while only actively executing runs count against the execution slot or receive shutdown aborts.
 * Terminal handles move atomically into the access-ordered 100-entry replay cache.
 *
 * @author kongweiguang
 */
final class RunRegistry {
    private static final int RECENT_RUN_LIMIT = 100;

    private final Object lock = new Object();
    private final LinkedHashMap<String, AgentRun> executingRuns = new LinkedHashMap<>();
    private final LinkedHashMap<String, AgentRun> suspendedRuns = new LinkedHashMap<>();
    private final LinkedHashMap<String, AgentRun> recentTerminalRuns =
            new LinkedHashMap<>(16, 0.75f, true);
    private final Map<RunKey, AgentRun> registeredHandles = new LinkedHashMap<>();

    /**
     * Registers or refreshes a run and moves it into the terminal replay cache on completion.
     *
     * <p>Callback installation is idempotent by full {@code (sessionId, runId)} identity and handle
     * identity. Repeated child projections therefore cannot accumulate callbacks on one AgentRun;
     * a genuinely restored handle may replace the old handle without its stale callback winning.
     */
    void register(AgentRun run) {
        Objects.requireNonNull(run, "run");
        RunKey key = new RunKey(run.sessionId(), run.runId());
        boolean installCallback;
        synchronized (lock) {
            installCallback = registeredHandles.get(key) != run;
            if (installCallback) {
                registeredHandles.put(key, run);
            }
            reconcileLocked(run);
        }
        if (installCallback) {
            run.result().whenComplete((ignored, error) -> markTerminal(key, run));
        }
    }

    /** Finds an executing, suspended, or recently terminal run by identity. */
    Optional<AgentRun> find(String runId) {
        Objects.requireNonNull(runId, "runId");
        synchronized (lock) {
            reconcileAllLocked();
            AgentRun executing = executingRuns.get(runId);
            if (executing != null) {
                return Optional.of(executing);
            }
            AgentRun suspended = suspendedRuns.get(runId);
            if (suspended != null) {
                return Optional.of(suspended);
            }
            return Optional.ofNullable(recentTerminalRuns.get(runId));
        }
    }

    /** Finds a run or throws the safe application 404 signal. */
    AgentRun require(String runId) {
        return find(runId).orElseThrow(() -> new DemoNotFoundException("Run not found: " + runId));
    }

    /** Returns a run only while it is actively executing, rejecting waiting or terminal runs. */
    AgentRun requireActive(String runId) {
        AgentRun run = require(runId);
        synchronized (lock) {
            reconcileAllLocked();
            AgentRun active = executingRuns.get(runId);
            if (active != run || active.state().isTerminal()
                    || active.state() == RunState.WAITING_APPROVAL) {
                throw new SessionBusyException(run.sessionId());
            }
            return active;
        }
    }

    /** Returns the actively executing run id for a session, or null when none executes. */
    String activeRunId(String sessionId) {
        Objects.requireNonNull(sessionId, "sessionId");
        synchronized (lock) {
            reconcileAllLocked();
            for (AgentRun run : executingRuns.values()) {
                if (run.sessionId().equals(sessionId)
                        && !run.state().isTerminal()
                        && run.state() != RunState.WAITING_APPROVAL) {
                    return run.runId();
                }
            }
            return null;
        }
    }

    /** Returns the suspended waiting-approval run id for a session, or null when none waits. */
    String suspendedRunId(String sessionId) {
        Objects.requireNonNull(sessionId, "sessionId");
        synchronized (lock) {
            reconcileAllLocked();
            for (AgentRun run : suspendedRuns.values()) {
                if (run.sessionId().equals(sessionId)
                        && run.state() == RunState.WAITING_APPROVAL) {
                    return run.runId();
                }
            }
            return null;
        }
    }

    /** Returns the number of actively executing runs; waiting runs are excluded. */
    int activeCount() {
        synchronized (lock) {
            reconcileAllLocked();
            return executingRuns.size();
        }
    }

    /** Returns the number of durable approval-suspended runs. */
    int waitingCount() {
        synchronized (lock) {
            reconcileAllLocked();
            return suspendedRuns.size();
        }
    }

    /** Returns whether one run identity is currently tracked as suspended for approval. */
    boolean isSuspended(String runId) {
        Objects.requireNonNull(runId, "runId");
        synchronized (lock) {
            reconcileAllLocked();
            return suspendedRuns.containsKey(runId);
        }
    }

    /** Rejects configuration changes while any executing or approval-suspended run exists. */
    void ensureNoActiveOrSuspendedRuns() {
        synchronized (lock) {
            reconcileAllLocked();
            AgentRun executing = executingRuns.values().stream().findFirst().orElse(null);
            if (executing != null) {
                throw new SessionBusyException(executing.sessionId());
            }
            AgentRun suspended = suspendedRuns.values().stream().findFirst().orElse(null);
            if (suspended != null) {
                throw new SessionBusyException(suspended.sessionId());
            }
        }
    }

    /** Evicts only terminal replay entries belonging to a deleted session. */
    void removeSession(String sessionId) {
        Objects.requireNonNull(sessionId, "sessionId");
        synchronized (lock) {
            reconcileAllLocked();
            recentTerminalRuns.entrySet()
                    .removeIf(entry -> sessionId.equals(entry.getValue().sessionId()));
            registeredHandles.entrySet()
                    .removeIf(entry -> sessionId.equals(entry.getKey().sessionId()));
        }
    }

    /**
     * Requests cooperative cancellation for actively executing runs only during shutdown.
     *
     * <p>Runs suspended at a durable approval checkpoint are intentionally left untouched so their
     * recovery state survives a process restart; only an explicit user abort cancels them.
     */
    void abortAll(String reason) {
        List<AgentRun> executing = new ArrayList<>();
        synchronized (lock) {
            reconcileAllLocked();
            for (AgentRun run : executingRuns.values()) {
                if (!run.state().isTerminal() && run.state() != RunState.WAITING_APPROVAL) {
                    executing.add(run);
                }
            }
        }
        for (AgentRun run : executing) {
            run.abort(reason);
        }
    }

    /** Releases all registry references after the owning runtime has been closed. */
    void clear() {
        synchronized (lock) {
            executingRuns.clear();
            suspendedRuns.clear();
            recentTerminalRuns.clear();
            registeredHandles.clear();
        }
    }

    /** Moves a completed handle into replay only while it remains the current registered handle. */
    private void markTerminal(RunKey key, AgentRun run) {
        synchronized (lock) {
            if (registeredHandles.get(key) == run) {
                reconcileLocked(run);
            }
        }
    }

    /** Reclassifies every live handle in case it transitioned without an explicit registry call. */
    private void reconcileAllLocked() {
        if (executingRuns.isEmpty() && suspendedRuns.isEmpty()) {
            return;
        }
        List<AgentRun> live = new ArrayList<>(executingRuns.size() + suspendedRuns.size());
        live.addAll(executingRuns.values());
        live.addAll(suspendedRuns.values());
        for (AgentRun run : live) {
            reconcileLocked(run);
        }
    }

    /** Places one handle into the executing, suspended, or bounded terminal LRU partition. */
    private void reconcileLocked(AgentRun run) {
        String runId = run.runId();
        RunState state = run.state();
        if (state.isTerminal()) {
            executingRuns.remove(runId);
            suspendedRuns.remove(runId);
            recentTerminalRuns.remove(runId);
            recentTerminalRuns.put(runId, run);
            while (recentTerminalRuns.size() > RECENT_RUN_LIMIT) {
                String eldestId = recentTerminalRuns.keySet().iterator().next();
                AgentRun eldest = recentTerminalRuns.remove(eldestId);
                RunKey eldestKey = new RunKey(eldest.sessionId(), eldest.runId());
                if (registeredHandles.get(eldestKey) == eldest) {
                    registeredHandles.remove(eldestKey);
                }
            }
            return;
        }
        recentTerminalRuns.remove(runId);
        if (state == RunState.WAITING_APPROVAL) {
            executingRuns.remove(runId);
            suspendedRuns.put(runId, run);
            return;
        }
        suspendedRuns.remove(runId);
        executingRuns.put(runId, run);
    }

    /** Full durable run identity used solely for handle-identity callback deduplication. */
    private record RunKey(String sessionId, String runId) {
    }
}
