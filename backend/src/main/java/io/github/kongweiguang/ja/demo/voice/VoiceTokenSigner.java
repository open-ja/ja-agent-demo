/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.voice;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.Base64;
import java.util.Objects;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

/**
 * Pure-JDK HS256 JWT signer for LiveKit participant and agent access tokens.
 *
 * <p>Deliberately avoids third-party JWT dependencies and scopes every token strictly to one
 * {@code roomName} and {@code identity}. Participant tokens carry minimal publish/subscribe/data
 * permissions without {@code agent} privileges, whereas agent tokens include {@code kind: "agent"}
 * and {@code video.agent: true} so LiveKit frontends recognize the Java backend as a voice agent.
 *
 * @author kongweiguang
 */
public final class VoiceTokenSigner {
    private static final Base64.Encoder BASE64_URL = Base64.getUrlEncoder().withoutPadding();
    private static final String HEADER = encode("{\"alg\":\"HS256\",\"typ\":\"JWT\"}");
    private static final long NOT_BEFORE_SKEW_SECONDS = 5L;

    private final Clock clock;

    /** Creates a signer using the system UTC clock. */
    public VoiceTokenSigner() {
        this(Clock.systemUTC());
    }

    /** Creates a signer with an injectable clock for deterministic expiration tests. */
    public VoiceTokenSigner(Clock clock) {
        this.clock = Objects.requireNonNull(clock, "clock");
    }

    /** Signed LiveKit JWT paired with its authoritative expiration instant. */
    public record SignedToken(String token, Instant expiresAt) {
        public SignedToken {
            Objects.requireNonNull(token, "token");
            Objects.requireNonNull(expiresAt, "expiresAt");
        }
    }

    /**
     * Signs a minimal-privilege browser participant token bound to a single LiveKit room.
     */
    public SignedToken signParticipantToken(
            String apiKey,
            String apiSecret,
            String roomName,
            String identity,
            String displayName,
            Duration ttl) {
        return sign(apiKey, apiSecret, roomName, identity, displayName, false, ttl);
    }

    /**
     * Signs a backend agent token marked with {@code kind: "agent"} and {@code video.agent: true}.
     */
    public SignedToken signAgentToken(
            String apiKey,
            String apiSecret,
            String roomName,
            String agentIdentity,
            Duration ttl) {
        return sign(apiKey, apiSecret, roomName, agentIdentity, agentIdentity, true, ttl);
    }

    /** Validates all security-sensitive inputs before emitting a signed HS256 JWT. */
    private SignedToken sign(
            String apiKey,
            String apiSecret,
            String roomName,
            String identity,
            String displayName,
            boolean agent,
            Duration ttl) {
        String validKey = requireNonBlank(apiKey, "apiKey");
        String validSecret = requireNonBlank(apiSecret, "apiSecret");
        String validRoom = requireNonBlank(roomName, "roomName");
        String validIdentity = requireNonBlank(identity, "identity");
        long nowEpoch = clock.instant().getEpochSecond();
        long expEpoch = computeExpEpoch(nowEpoch, ttl);

        StringBuilder payload = new StringBuilder(256);
        payload.append('{')
                .append("\"iss\":\"").append(escapeJson(validKey)).append("\",")
                .append("\"sub\":\"").append(escapeJson(validIdentity)).append("\",");
        if (displayName != null && !displayName.isBlank()) {
            payload.append("\"name\":\"").append(escapeJson(displayName.strip())).append("\",");
        }
        if (agent) {
            payload.append("\"kind\":\"agent\",");
        }
        payload.append("\"nbf\":").append(Math.max(0L, nowEpoch - NOT_BEFORE_SKEW_SECONDS)).append(',')
                .append("\"exp\":").append(expEpoch).append(',')
                .append("\"video\":{")
                .append("\"room\":\"").append(escapeJson(validRoom)).append("\",")
                .append("\"roomJoin\":true,");
        if (agent) {
            payload.append("\"agent\":true,");
        }
        payload.append("\"canPublish\":true,")
                .append("\"canSubscribe\":true,")
                .append("\"canPublishData\":true");
        if (agent) {
            // Only the backend voice agent updates lk.agent.state participant attributes.
            payload.append(",\"canUpdateOwnMetadata\":true");
        }
        payload.append("}}");

        String signingInput = HEADER + "." + encode(payload.toString());
        byte[] signature = hmacSha256(signingInput, validSecret);
        String jwt = signingInput + "." + BASE64_URL.encodeToString(signature);
        return new SignedToken(jwt, Instant.ofEpochSecond(expEpoch));
    }

    private static long computeExpEpoch(long nowEpoch, Duration ttl) {
        Objects.requireNonNull(ttl, "ttl");
        long ttlSeconds = ttl.getSeconds();
        if (ttl.isNegative() || ttl.isZero() || ttlSeconds <= 0L) {
            throw new IllegalArgumentException("token ttl must be positive");
        }
        try {
            return Math.addExact(nowEpoch, ttlSeconds);
        } catch (ArithmeticException overflow) {
            throw new IllegalArgumentException("token ttl overflows epoch seconds", overflow);
        }
    }

    private static String requireNonBlank(String value, String name) {
        if (value == null || value.isBlank()) {
            throw new IllegalArgumentException(name + " must not be blank");
        }
        return value;
    }

    private static byte[] hmacSha256(String signingInput, String secret) {
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(secret.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
            return mac.doFinal(signingInput.getBytes(StandardCharsets.UTF_8));
        } catch (Exception failure) {
            throw new IllegalStateException("Failed to sign LiveKit access token", failure);
        }
    }

    private static String encode(String value) {
        return BASE64_URL.encodeToString(value.getBytes(StandardCharsets.UTF_8));
    }

    private static String escapeJson(String value) {
        StringBuilder escaped = new StringBuilder(value.length() + 8);
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            switch (c) {
                case '"' -> escaped.append("\\\"");
                case '\\' -> escaped.append("\\\\");
                case '\b' -> escaped.append("\\b");
                case '\f' -> escaped.append("\\f");
                case '\n' -> escaped.append("\\n");
                case '\r' -> escaped.append("\\r");
                case '\t' -> escaped.append("\\t");
                default -> {
                    if (c < 0x20) {
                        escaped.append(String.format("\\u%04x", (int) c));
                    } else {
                        escaped.append(c);
                    }
                }
            }
        }
        return escaped.toString();
    }
}
