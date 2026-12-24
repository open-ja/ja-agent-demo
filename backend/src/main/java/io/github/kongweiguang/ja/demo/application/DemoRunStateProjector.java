/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.application;

import io.github.kongweiguang.ja.agent.run.RunState;
import io.github.kongweiguang.ja.agent.store.StoredRun;
import java.util.Objects;

/**
 * Projects durable run state for APIs while preserving cancellation intent held beside a live lease.
 *
 * @author kongweiguang
 */
public final class DemoRunStateProjector {
    /** Prevents instantiation of this stateless projection utility. */
    private DemoRunStateProjector() {
    }

    /**
     * Returns the state clients should observe without mutating Ja's lease-owned durable state.
     *
     * <p>Terminal outcomes remain authoritative; an unknown side effect remains explicit, while
     * cancellation intent on a live run is surfaced as {@code CANCEL_REQUESTED}.
     */
    public static String effectiveRunState(StoredRun stored) {
        Objects.requireNonNull(stored, "stored");
        RunState state = stored.state();
        if (state.isTerminal()) {
            return state.name();
        }
        if (state == RunState.OUTCOME_UNKNOWN) {
            return RunState.OUTCOME_UNKNOWN.name();
        }
        if (stored.isCancelRequested()) {
            return RunState.CANCEL_REQUESTED.name();
        }
        return state.name();
    }
}
