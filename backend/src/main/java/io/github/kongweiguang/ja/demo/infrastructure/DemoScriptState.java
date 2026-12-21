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

    /** Creates state from the first user prompt in a run. */
    DemoScriptState(DemoScenario scenario, String originalPrompt) {
        this.scenario = scenario;
        this.originalPrompt = originalPrompt;
        this.lastUserText = originalPrompt;
    }

    /** Records newly arrived guidance and returns an immutable snapshot to one provider execution. */
    synchronized Snapshot update(int turn, String latestUserText) {
        if (turn > 1
                && latestUserText != null
                && !latestUserText.equals(lastUserText)
                && !latestUserText.equals(originalPrompt)) {
            guidance = latestUserText;
        }
        lastUserText = latestUserText;
        return new Snapshot(scenario, guidance, originalPrompt);
    }

    /** Immutable state published to one provider execution. */
    record Snapshot(DemoScenario scenario, String guidance, String originalPrompt) {
    }
}
