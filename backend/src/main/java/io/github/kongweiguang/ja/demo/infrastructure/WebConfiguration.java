/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.infrastructure;

import io.github.kongweiguang.ja.demo.application.DemoProperties;
import io.github.kongweiguang.ja.demo.interfaces.web.RequestCorrelationFilter;
import io.github.kongweiguang.ja.protocol.aisdk.AiSdkProtocolAdapter;
import java.util.List;
import org.springframework.context.annotation.Configuration;
import org.springframework.web.servlet.config.annotation.CorsRegistry;
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer;

/**
 * Explicit development CORS policy; same-origin production deployments need no mapping.
 *
 * @author kongweiguang
 */
@Configuration(proxyBeanMethods = false)
public class WebConfiguration implements WebMvcConfigurer {
    private final DemoProperties properties;

    /** Captures only the non-secret origin allowlist. */
    public WebConfiguration(DemoProperties properties) {
        this.properties = properties;
    }

    /** Allows the two Vite origins and SSE/protocol reconciliation headers only for the versioned API. */
    @Override
    public void addCorsMappings(CorsRegistry registry) {
        List<String> origins = properties.getAllowedOrigins().stream()
                .filter(origin -> origin != null && !origin.isBlank())
                .map(String::trim)
                .toList();
        if (origins.isEmpty()) {
            return;
        }
        registry.addMapping("/api/v1/**")
                .allowedOrigins(origins.toArray(String[]::new))
                .allowedMethods("GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS")
                .allowedHeaders(
                        "Content-Type",
                        "Accept",
                        "Last-Event-ID",
                        "Cache-Control",
                        "X-Ja-Session-Id",
                        "Authorization",
                        "x-api-key",
                        "x-goog-api-key",
                        "anthropic-version",
                        RequestCorrelationFilter.HEADER)
                .exposedHeaders(
                        RequestCorrelationFilter.HEADER,
                        "X-Ja-Stream-Epoch",
                        AiSdkProtocolAdapter.STREAM_PROTOCOL_HEADER)
                .allowCredentials(false)
                .maxAge(3_600);
    }
}
