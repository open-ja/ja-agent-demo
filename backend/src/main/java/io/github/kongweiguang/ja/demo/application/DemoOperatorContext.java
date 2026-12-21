/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.application;

import io.github.kongweiguang.ja.agent.domain.session.SessionKey;
import java.util.Objects;

/**
 * Authenticated business identity and its durable tenant/user partition.
 *
 * <p>The loopback single-operator demo deliberately retains the historical default partition so
 * existing local sessions remain visible. Authenticated and trusted-proxy identities instead use
 * an explicitly namespaced user partition ({@code op:<identity>}), preventing both cross-user
 * session/run access and collision with the historical {@code default} partition.
 *
 * @author kongweiguang
 */
public record DemoOperatorContext(String identity, String tenantId, String userId) {
    /** Namespace prefix distinguishing verified identities from the single-operator partition. */
    private static final String AUTHENTICATED_PARTITION_PREFIX = "op:";

    /** Validates and normalizes the identity boundary before any store access. */
    public DemoOperatorContext {
        if (identity == null || identity.isBlank()) {
            throw new IllegalArgumentException("operator identity must not be blank");
        }
        identity = identity.strip();
        if (identity.length() > 128) {
            throw new IllegalArgumentException("operator identity is too long");
        }
        tenantId = tenantId == null || tenantId.isBlank()
                ? SessionKey.DEFAULT_TENANT
                : tenantId.strip();
        userId = userId == null || userId.isBlank()
                ? SessionKey.DEFAULT_USER
                : userId.strip();
    }

    /** Returns the backward-compatible direct-application and single-operator context. */
    public static DemoOperatorContext defaultOperator() {
        return singleOperator("demo-operator");
    }

    /** Returns the explicitly isolated single-operator context in the historical default partition. */
    public static DemoOperatorContext singleOperator(String identity) {
        return new DemoOperatorContext(
                identity, SessionKey.DEFAULT_TENANT, SessionKey.DEFAULT_USER);
    }

    /** Returns a verified multi-user context isolated by the authenticated identity name. */
    public static DemoOperatorContext authenticated(String identity) {
        String normalized = Objects.requireNonNull(identity, "identity").strip();
        if (normalized.isEmpty()) {
            throw new IllegalArgumentException("operator identity must not be blank");
        }
        return new DemoOperatorContext(
                normalized, SessionKey.DEFAULT_TENANT, AUTHENTICATED_PARTITION_PREFIX + normalized);
    }

    /** Derives the full durable key for one session without trusting a caller-supplied partition. */
    public SessionKey sessionKey(String sessionId) {
        return new SessionKey(tenantId, userId, sessionId);
    }
}
