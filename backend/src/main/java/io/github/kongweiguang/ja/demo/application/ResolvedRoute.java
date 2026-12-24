/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.application;

import java.net.URI;
import java.util.Objects;

/**
 * Single resolved route computed once from {@link RuntimeConfig} via {@code ModelRouteSupport}.
 *
 * <p>Sharing this value across credential preparation, {@code ModelRef} construction, and
 * capability resolution prevents template URLs (such as Gemini {@code {model}} / {@code {modelId}})
 * from being re-parsed inconsistently across subsystems.
 *
 * @author kongweiguang
 */
record ResolvedRoute(RuntimeConfig config, URI endpoint, String normalizedOrigin) {
    /** Enforces non-null endpoint and normalized origin for every live provider route. */
    ResolvedRoute {
        Objects.requireNonNull(config, "config");
        if (!config.isDemo()) {
            Objects.requireNonNull(endpoint, "endpoint");
            if (normalizedOrigin == null || normalizedOrigin.isBlank()) {
                throw new IllegalArgumentException(
                        "Model endpoint must have a valid scheme://host:port origin");
            }
        }
    }
}
