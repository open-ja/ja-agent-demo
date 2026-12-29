/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.voice;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.Base64;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import org.junit.jupiter.api.Test;

/**
 * Unit tests for {@link VoiceTokenSigner}: HS256 signature verification, participant vs agent
 * grant isolation, deterministic expiry, and input validation.
 *
 * @author kongweiguang
 */
class VoiceTokenSignerTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final Instant FIXED_NOW = Instant.parse("2026-12-29T13:20:00Z");
    private static final Clock FIXED_CLOCK = Clock.fixed(FIXED_NOW, ZoneOffset.UTC);

    /** Verifies browser participant tokens carry minimal grants without agent privileges. */
    @Test
    void signsParticipantTokenWithExpectedClaimsAndValidHmac() throws Exception {
        VoiceTokenSigner signer = new VoiceTokenSigner(FIXED_CLOCK);
        VoiceTokenSigner.SignedToken signed = signer.signParticipantToken(
                "devkey",
                "secret-key",
                "ja-voice-abc123",
                "ja-user-abc123",
                "demo-operator",
                Duration.ofMinutes(15));

        assertThat(signed.expiresAt()).isEqualTo(FIXED_NOW.plus(Duration.ofMinutes(15)));
        String[] parts = signed.token().split("\\.");
        assertThat(parts).hasSize(3);
        assertHmacMatches(parts[0] + "." + parts[1], parts[2], "secret-key");

        JsonNode header = JSON.readTree(Base64.getUrlDecoder().decode(parts[0]));
        assertThat(header.path("alg").asText()).isEqualTo("HS256");
        assertThat(header.path("typ").asText()).isEqualTo("JWT");

        JsonNode payload = JSON.readTree(Base64.getUrlDecoder().decode(parts[1]));
        assertThat(payload.path("iss").asText()).isEqualTo("devkey");
        assertThat(payload.path("sub").asText()).isEqualTo("ja-user-abc123");
        assertThat(payload.path("name").asText()).isEqualTo("demo-operator");
        assertThat(payload.has("kind")).isFalse();
        assertThat(payload.path("nbf").asLong()).isEqualTo(FIXED_NOW.getEpochSecond() - 5);
        assertThat(payload.path("exp").asLong())
                .isEqualTo(FIXED_NOW.plus(Duration.ofMinutes(15)).getEpochSecond());

        JsonNode video = payload.path("video");
        assertThat(video.path("room").asText()).isEqualTo("ja-voice-abc123");
        assertThat(video.path("roomJoin").asBoolean()).isTrue();
        assertThat(video.has("agent")).isFalse();
        assertThat(video.path("canPublish").asBoolean()).isTrue();
        assertThat(video.path("canSubscribe").asBoolean()).isTrue();
        assertThat(video.path("canPublishData").asBoolean()).isTrue();
        assertThat(video.has("canUpdateOwnMetadata")).isFalse();
    }

    /** Verifies backend agent tokens carry {@code kind: "agent"} and {@code video.agent: true}. */
    @Test
    void signsAgentTokenWithAgentKindAndGrant() throws Exception {
        VoiceTokenSigner signer = new VoiceTokenSigner(FIXED_CLOCK);
        VoiceTokenSigner.SignedToken signed = signer.signAgentToken(
                "devkey",
                "secret-key",
                "ja-voice-xyz",
                "ja-voice-agent",
                Duration.ofMinutes(10));

        String[] parts = signed.token().split("\\.");
        assertHmacMatches(parts[0] + "." + parts[1], parts[2], "secret-key");

        JsonNode payload = JSON.readTree(Base64.getUrlDecoder().decode(parts[1]));
        assertThat(payload.path("kind").asText()).isEqualTo("agent");
        assertThat(payload.path("sub").asText()).isEqualTo("ja-voice-agent");
        assertThat(payload.path("video").path("agent").asBoolean()).isTrue();
        assertThat(payload.path("video").path("room").asText()).isEqualTo("ja-voice-xyz");
        assertThat(payload.path("video").path("canUpdateOwnMetadata").asBoolean()).isTrue();
    }

    /** Rejects blank credentials, empty room/identity, and non-positive or overflowing TTLs. */
    @Test
    void rejectsInvalidInputs() {
        VoiceTokenSigner signer = new VoiceTokenSigner(FIXED_CLOCK);
        Duration validTtl = Duration.ofMinutes(5);

        assertThatThrownBy(() -> signer.signParticipantToken(
                " ", "secret", "room", "user", "user", validTtl))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> signer.signParticipantToken(
                "key", "", "room", "user", "user", validTtl))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> signer.signParticipantToken(
                "key", "secret", " ", "user", "user", validTtl))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> signer.signParticipantToken(
                "key", "secret", "room", "", "user", validTtl))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> signer.signParticipantToken(
                "key", "secret", "room", "user", "user", Duration.ZERO))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> signer.signParticipantToken(
                "key", "secret", "room", "user", "user", Duration.ofSeconds(-10)))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> signer.signParticipantToken(
                "key", "secret", "room", "user", "user", Duration.ofSeconds(Long.MAX_VALUE)))
                .isInstanceOf(IllegalArgumentException.class);
    }

    private static void assertHmacMatches(String signingInput, String encodedSig, String secret)
            throws Exception {
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(secret.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
        String expected = Base64.getUrlEncoder().withoutPadding()
                .encodeToString(mac.doFinal(signingInput.getBytes(StandardCharsets.UTF_8)));
        assertThat(encodedSig).isEqualTo(expected);
    }
}
