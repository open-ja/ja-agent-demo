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
import java.math.BigDecimal;
import org.junit.jupiter.api.Test;

/**
 * Verifies {@link DemoHealthController} performs a single aggregated store-summary lookup.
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

        DemoHealthController controller = new DemoHealthController(manager);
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
}
