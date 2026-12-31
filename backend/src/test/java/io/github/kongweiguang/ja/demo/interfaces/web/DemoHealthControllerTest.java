/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.interfaces.web;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import io.github.kongweiguang.ja.demo.application.DemoRuntimeManager;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.HealthResponse;
import io.github.kongweiguang.ja.starter.common.properties.JaStorageProperties;
import java.math.BigDecimal;
import javax.sql.DataSource;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.ObjectProvider;

/**
 * Verifies {@link DemoHealthController} performs a single aggregated store-summary lookup and
 * reports the effective normalized {@code ja.storage.mode}.
 *
 * @author kongweiguang
 */
class DemoHealthControllerTest {

    /** Ensures /api/v1/health reads run counts in one call rather than three separate scans. */
    @Test
    void healthUsesSingleRunStateCountsCall() {
        DemoRuntimeManager manager = mock(DemoRuntimeManager.class);
        when(manager.runStateCounts()).thenReturn(
                new DemoRuntimeManager.RunStateCounts(2, 3, 1, new BigDecimal("0.42")));
        JaStorageProperties storageProperties = new JaStorageProperties();
        storageProperties.setMode(JaStorageProperties.Mode.JDBC);
        ObjectProvider<DataSource> dsProvider = dataSourceProvider(mock(DataSource.class));

        DemoHealthController controller =
                new DemoHealthController(manager, storageProperties, dsProvider);
        HealthResponse response = controller.health();

        assertThat(response.status()).isEqualTo("UP");
        assertThat(response.store()).isEqualTo("jdbc");
        assertThat(response.activeRuns()).isEqualTo(2);
        assertThat(response.waitingRuns()).isEqualTo(3);
        assertThat(response.unknownOutcomeRuns()).isEqualTo(1);
        verify(manager, times(1)).runStateCounts();
        verify(manager, never()).activeRunCount();
        verify(manager, never()).waitingRunCount();
        verify(manager, never()).unknownOutcomeRunCount();
    }

    /** Ensures /api/v1/health reflects local, ephemeral, and auto modes in lowercase. */
    @Test
    void healthReflectsConfiguredStorageModes() {
        DemoRuntimeManager manager = mock(DemoRuntimeManager.class);
        when(manager.runStateCounts()).thenReturn(
                new DemoRuntimeManager.RunStateCounts(0, 0, 0, BigDecimal.ZERO));

        JaStorageProperties localProps = new JaStorageProperties();
        localProps.setMode(JaStorageProperties.Mode.LOCAL);
        assertThat(new DemoHealthController(manager, localProps, dataSourceProvider(null))
                .health().store()).isEqualTo("local");

        JaStorageProperties ephemeralProps = new JaStorageProperties();
        ephemeralProps.setMode(JaStorageProperties.Mode.EPHEMERAL);
        assertThat(new DemoHealthController(
                manager, ephemeralProps, dataSourceProvider(mock(DataSource.class)))
                .health().store()).isEqualTo("ephemeral");

        JaStorageProperties autoProps = new JaStorageProperties();
        autoProps.setMode(JaStorageProperties.Mode.AUTO);
        assertThat(new DemoHealthController(
                manager, autoProps, dataSourceProvider(mock(DataSource.class)))
                .health().store()).isEqualTo("jdbc");
        assertThat(new DemoHealthController(manager, autoProps, dataSourceProvider(null))
                .health().store()).isEqualTo("local");
    }

    private static ObjectProvider<DataSource> dataSourceProvider(DataSource dataSource) {
        @SuppressWarnings("unchecked")
        ObjectProvider<DataSource> provider = mock(ObjectProvider.class);
        when(provider.getIfAvailable()).thenReturn(dataSource);
        return provider;
    }
}
