/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.interfaces.web;

import io.github.kongweiguang.ja.demo.application.DemoRuntimeManager;
import io.github.kongweiguang.ja.spring.web.AgentSseBridge;
import java.lang.reflect.Method;
import java.util.Objects;
import java.util.Optional;
import org.springframework.stereotype.Component;

/**
 * Selects one authoritative SSE epoch without competing with a newer Starter bridge.
 *
 * <p>The installed Starter exposes no epoch API, so the manager supplies a stable per-run epoch.
 * When a newer bridge exposes {@code streamEpoch()}, reflection reuses that native value instead;
 * this keeps the demo source-compatible across both Starter generations.
 *
 * @author kongweiguang
 */
@Component
public class DemoStreamEpochResolver {
    private static final Optional<Method> BRIDGE_EPOCH_METHOD = findBridgeEpochMethod();

    private final DemoRuntimeManager manager;
    private final AgentSseBridge sseBridge;

    /** Creates the epoch selector around the shared manager and Starter bridge. */
    public DemoStreamEpochResolver(DemoRuntimeManager manager, AgentSseBridge sseBridge) {
        this.manager = Objects.requireNonNull(manager, "manager");
        this.sseBridge = Objects.requireNonNull(sseBridge, "sseBridge");
    }

    /** Returns the native bridge epoch when available, otherwise the run's manager-owned epoch. */
    public String epochFor(String runId) {
        if (runId == null || runId.isBlank()) {
            return null;
        }
        if (BRIDGE_EPOCH_METHOD.isPresent()) {
            try {
                Object value = BRIDGE_EPOCH_METHOD.get().invoke(sseBridge);
                if (value instanceof String epoch && !epoch.isBlank()) {
                    return epoch;
                }
            } catch (ReflectiveOperationException | RuntimeException ignored) {
                // Fall back to the demo epoch when an optional newer bridge cannot be read.
            }
        }
        return manager.streamEpoch(runId);
    }

    /** Finds the optional native epoch accessor without requiring a newer compile-time artifact. */
    private static Optional<Method> findBridgeEpochMethod() {
        try {
            return Optional.of(AgentSseBridge.class.getMethod("streamEpoch"));
        } catch (NoSuchMethodException ignored) {
            return Optional.empty();
        }
    }
}
