/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.interfaces.web;

import io.github.kongweiguang.ja.demo.application.DemoRuntimeManager;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.HealthResponse;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

/**
 * Lightweight application health endpoint exposing authoritative durable run counts.
 *
 * @author kongweiguang
 */
@RestController
@RequestMapping("/api/v1")
public class DemoHealthController {
    private final DemoRuntimeManager manager;

    /** Creates the health endpoint around the shared runtime coordinator. */
    public DemoHealthController(DemoRuntimeManager manager) {
        this.manager = manager;
    }

    /** Returns safe runtime health including active, waiting, and unknown-outcome run counts. */
    @GetMapping("/health")
    public HealthResponse health() {
        DemoRuntimeManager.RunStateCounts counts = manager.runStateCounts();
        return new HealthResponse(
                "UP",
                System.getProperty("java.version", "unknown"),
                "jdbc",
                counts.activeRuns(),
                counts.waitingRuns(),
                counts.unknownOutcomeRuns());
    }
}
