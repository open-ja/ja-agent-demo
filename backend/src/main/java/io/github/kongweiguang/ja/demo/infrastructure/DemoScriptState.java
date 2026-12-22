/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.infrastructure;

/**
 * Mutable per-run scenario memory with serialized steering/follow-up snapshot updates.
 *
 * @author kongweiguang
 */
final class DemoScriptState {
    private final DemoScenario scenario;
    private final String originalPrompt;
    private String lastUserText;
    private String guidance;
    private boolean firstTurnSeen;
    private boolean toolBatchEmitted;

    /** Creates state from the first user prompt in a run. */
    DemoScriptState(DemoScenario scenario, String originalPrompt) {
        this.scenario = scenario;
        this.originalPrompt = originalPrompt;
        this.lastUserText = originalPrompt;
    }

    /**
     * Records newly arrived steering/follow-up guidance and returns an immutable snapshot to one
     * provider execution.
     *
     * <p>Tracks {@code firstTurnSeen} in addition to {@code turn > 1} because Ja 1.0 uses 0-based
     * {@code turnIndex} metadata, so the first continuation turn after tool execution arrives with
     * {@code turnIndex = 1}.
     */
    synchronized Snapshot update(int turn, String latestUserText) {
        if ((firstTurnSeen || turn > 1)
                && latestUserText != null
                && !latestUserText.equals(lastUserText)
                && !latestUserText.equals(originalPrompt)) {
            guidance = latestUserText;
        }
        firstTurnSeen = true;
        lastUserText = latestUserText;
        return new Snapshot(scenario, guidance, originalPrompt, toolBatchEmitted);
    }

    /**
     * Marks that this run has already emitted its tool-first batch so subsequent mid-run
     * {@code STEER}/{@code FOLLOW_UP} messages summarize results instead of looping the batch.
     */
    synchronized void markToolBatchEmitted() {
        toolBatchEmitted = true;
    }

    /** Immutable state published to one provider execution. */
    record Snapshot(
            DemoScenario scenario,
            String guidance,
            String originalPrompt,
            boolean toolBatchEmitted) {
    }
}
