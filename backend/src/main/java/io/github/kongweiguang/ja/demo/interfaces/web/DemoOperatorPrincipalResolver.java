/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.interfaces.web;

import io.github.kongweiguang.ja.demo.application.DemoOperatorContext;
import io.github.kongweiguang.ja.demo.application.DemoProperties;
import jakarta.servlet.http.HttpServletRequest;
import java.security.Principal;
import java.util.Objects;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Component;
import org.springframework.web.server.ResponseStatusException;

/**
 * Resolves one consistent operator identity and ownership partition for every demo web adapter.
 *
 * <p>Container authentication always wins. A header is considered only in explicit trusted-proxy
 * mode; otherwise the configured single-operator identity is used and the server remains bound to
 * loopback by default. This prevents clients from spoofing ownership through a plain header. In
 * trusted-proxy mode a request without either authenticated identity fails closed with 401 rather
 * than silently sharing the historical single-operator partition.
 *
 * @author kongweiguang
 */
@Component
public class DemoOperatorPrincipalResolver {
    private final DemoProperties properties;

    /** Creates the resolver from the externalized demo ownership policy. */
    public DemoOperatorPrincipalResolver(DemoProperties properties) {
        this.properties = Objects.requireNonNull(properties, "properties");
    }

    /** Resolves the request principal, trusted-proxy identity, or explicit single operator. */
    public DemoOperatorContext resolve(HttpServletRequest request) {
        Objects.requireNonNull(request, "request");
        Principal principal = request.getUserPrincipal();
        if (principal != null && principal.getName() != null && !principal.getName().isBlank()) {
            return DemoOperatorContext.authenticated(principal.getName());
        }
        if (properties.isTrustedProxyMode()) {
            String headerName = properties.getOperatorHeader();
            String headerIdentity = headerName == null || headerName.isBlank()
                    ? null
                    : request.getHeader(headerName);
            if (headerIdentity == null || headerIdentity.isBlank()) {
                throw new ResponseStatusException(
                        HttpStatus.UNAUTHORIZED, "Missing authenticated operator identity");
            }
            return DemoOperatorContext.authenticated(headerIdentity);
        }
        return DemoOperatorContext.singleOperator(properties.getOperatorId());
    }
}
