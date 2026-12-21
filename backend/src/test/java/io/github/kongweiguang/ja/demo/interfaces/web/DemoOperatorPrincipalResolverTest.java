/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.interfaces.web;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import io.github.kongweiguang.ja.agent.domain.session.SessionKey;
import io.github.kongweiguang.ja.demo.application.DemoOperatorContext;
import io.github.kongweiguang.ja.demo.application.DemoProperties;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpStatus;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.web.server.ResponseStatusException;

/**
 * Verifies authenticated, trusted-proxy, and loopback single-operator identity resolution.
 *
 * @author kongweiguang
 */
class DemoOperatorPrincipalResolverTest {
    /** Verifies plain headers are ignored and the default single operator retains old partitions. */
    @Test
    void defaultSingleOperatorIgnoresSpoofedHeaderAndRetainsDefaultPartition() {
        DemoProperties properties = new DemoProperties();
        MockHttpServletRequest request = new MockHttpServletRequest();
        request.addHeader("X-Ja-Operator", "attacker");

        DemoOperatorContext operator = new DemoOperatorPrincipalResolver(properties).resolve(request);

        assertThat(operator.identity()).isEqualTo("demo-operator");
        assertThat(operator.sessionKey("session-1"))
                .isEqualTo(new SessionKey(
                        SessionKey.DEFAULT_TENANT, SessionKey.DEFAULT_USER, "session-1"));
    }

    /** Verifies container authentication wins and isolates the user partition. */
    @Test
    void authenticatedPrincipalWinsOverHeaderAndConfiguredFallback() {
        DemoProperties properties = new DemoProperties();
        properties.setTrustedProxyMode(true);
        properties.setOperatorId("fallback");
        MockHttpServletRequest request = new MockHttpServletRequest();
        request.setUserPrincipal(() -> "alice");
        request.addHeader("X-Ja-Operator", "bob");

        DemoOperatorContext operator = new DemoOperatorPrincipalResolver(properties).resolve(request);

        assertThat(operator.identity()).isEqualTo("alice");
        assertThat(operator.userId()).isEqualTo("op:alice");
    }

    /** Verifies header identity is accepted only in explicit trusted-proxy mode. */
    @Test
    void trustedProxyHeaderIsUsedOnlyWhenEnabled() {
        DemoProperties properties = new DemoProperties();
        properties.setTrustedProxyMode(true);
        MockHttpServletRequest request = new MockHttpServletRequest();
        request.addHeader("X-Ja-Operator", "bob");

        DemoOperatorContext operator = new DemoOperatorPrincipalResolver(properties).resolve(request);

        assertThat(operator.identity()).isEqualTo("bob");
        assertThat(operator.sessionKey("session-1").userId()).isEqualTo("op:bob");
    }

    /** Verifies trusted-proxy mode rejects missing and blank identities instead of falling back. */
    @Test
    void trustedProxyModeFailsClosedWhenIdentityIsMissingOrBlank() {
        DemoProperties properties = new DemoProperties();
        properties.setTrustedProxyMode(true);
        DemoOperatorPrincipalResolver resolver = new DemoOperatorPrincipalResolver(properties);

        MockHttpServletRequest missing = new MockHttpServletRequest();
        assertThatThrownBy(() -> resolver.resolve(missing))
                .isInstanceOfSatisfying(ResponseStatusException.class, error -> {
                    assertThat(error.getStatusCode()).isEqualTo(HttpStatus.UNAUTHORIZED);
                    assertThat(error.getReason())
                            .isEqualTo("Missing authenticated operator identity");
                });

        MockHttpServletRequest blank = new MockHttpServletRequest();
        blank.addHeader("X-Ja-Operator", "   ");
        assertThatThrownBy(() -> resolver.resolve(blank))
                .isInstanceOfSatisfying(ResponseStatusException.class, error ->
                        assertThat(error.getStatusCode()).isEqualTo(HttpStatus.UNAUTHORIZED));
    }

    /** Verifies an authenticated operator named default cannot collide with the legacy partition. */
    @Test
    void authenticatedDefaultIdentityIsSeparatedFromSingleOperatorPartition() {
        DemoProperties properties = new DemoProperties();
        properties.setTrustedProxyMode(true);
        properties.setOperatorId("default");
        MockHttpServletRequest authenticated = new MockHttpServletRequest();
        authenticated.addHeader("X-Ja-Operator", "default");

        DemoOperatorContext proxyOperator =
                new DemoOperatorPrincipalResolver(properties).resolve(authenticated);
        DemoOperatorContext legacy = DemoOperatorContext.singleOperator("default");
        DemoOperatorContext principal = DemoOperatorContext.authenticated("default");

        assertThat(proxyOperator.sessionKey("session-1").userId()).isEqualTo("op:default");
        assertThat(principal.sessionKey("session-1").userId()).isEqualTo("op:default");
        assertThat(legacy.sessionKey("session-1").userId())
                .isEqualTo(SessionKey.DEFAULT_USER)
                .isNotEqualTo("op:default");
        assertThat(proxyOperator.sessionKey("session-1"))
                .isNotEqualTo(legacy.sessionKey("session-1"));
    }
}
