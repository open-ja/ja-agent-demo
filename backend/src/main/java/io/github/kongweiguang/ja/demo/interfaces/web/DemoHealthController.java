/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.interfaces.web;

import io.github.kongweiguang.ja.demo.application.DemoRuntimeManager;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.HealthResponse;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

/**
 * Lightweight application health adapter; Actuator separately exposes infrastructure health.
 *
 * @author kongweiguang
 */
@RestController
@RequestMapping("/api/v1")
public class DemoHealthController {
    private final DemoRuntimeManager manager;

    /** Creates the health endpoint with the active-run owner. */
    public DemoHealthController(DemoRuntimeManager manager) {
        this.manager = manager;
    }

    /** Returns the frozen health shape without exposing host or database connection details. */
    @GetMapping("/health")
    public HealthResponse health() {
        return new HealthResponse(
                "UP",
                System.getProperty("java.version", "unknown"),
                "jdbc",
                manager.activeRunCount(),
                manager.waitingRunCount());
    }
}
