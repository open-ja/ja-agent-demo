/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.interfaces.web;

import io.github.kongweiguang.ja.demo.application.DemoConfiguration;
import io.github.kongweiguang.ja.demo.application.DemoRuntimeManager;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.HealthResponse;
import io.github.kongweiguang.ja.starter.common.properties.JaStorageProperties;
import javax.sql.DataSource;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

/**
 * Lightweight application health endpoint exposing authoritative durable run counts and the
 * effective normalized {@code ja.storage.mode}.
 *
 * @author kongweiguang
 */
@RestController
@RequestMapping("/api/v1")
public class DemoHealthController {
    private final DemoRuntimeManager manager;
    private final JaStorageProperties storageProperties;
    private final ObjectProvider<DataSource> dataSourceProvider;

    /** Creates the health endpoint around the shared runtime coordinator and storage settings. */
    public DemoHealthController(
            DemoRuntimeManager manager,
            JaStorageProperties storageProperties,
            ObjectProvider<DataSource> dataSourceProvider) {
        this.manager = manager;
        this.storageProperties = storageProperties;
        this.dataSourceProvider = dataSourceProvider;
    }

    /** Returns safe runtime health including active, waiting, and unknown-outcome run counts. */
    @GetMapping("/health")
    public HealthResponse health() {
        DemoRuntimeManager.RunStateCounts counts = manager.runStateCounts();
        String storeMode = DemoConfiguration.resolveEffectiveStorageMode(
                storageProperties,
                dataSourceProvider != null && dataSourceProvider.getIfAvailable() != null);
        return new HealthResponse(
                "UP",
                System.getProperty("java.version", "unknown"),
                storeMode,
                counts.activeRuns(),
                counts.waitingRuns(),
                counts.unknownOutcomeRuns());
    }
}
