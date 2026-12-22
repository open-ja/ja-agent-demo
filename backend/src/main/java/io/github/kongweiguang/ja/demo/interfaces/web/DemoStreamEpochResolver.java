/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.interfaces.web;

import io.github.kongweiguang.ja.demo.application.DemoRuntimeManager;
import java.util.Objects;
import org.springframework.stereotype.Component;

/**
 * Exposes the authoritative Ja 1.0 stream epoch from the shared {@code EventDelivery} engine.
 *
 * @author kongweiguang
 */
@Component
public class DemoStreamEpochResolver {
    private final DemoRuntimeManager manager;

    /** Creates the resolver backed by the single shared runtime coordinator. */
    public DemoStreamEpochResolver(DemoRuntimeManager manager) {
        this.manager = Objects.requireNonNull(manager, "manager");
    }

    /** Returns the process-wide stream epoch stamped onto all SSE frames. */
    public String epoch() {
        return String.valueOf(manager.streamEpoch());
    }

    /** Returns the process-wide stream epoch for compatibility with run-scoped response builders. */
    public String epochFor(String runId) {
        if (runId == null || runId.isBlank()) {
            return null;
        }
        return epoch();
    }
}
