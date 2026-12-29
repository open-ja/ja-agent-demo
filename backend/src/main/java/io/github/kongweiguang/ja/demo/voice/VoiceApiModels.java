/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.voice;

import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Size;
import java.time.Instant;
import java.util.List;

/**
 * Transport DTOs for the {@code /api/v1/voice} REST contract.
 *
 * <p>Kept strictly separated from {@link io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels}
 * so digital-human voice APIs evolve independently without coupling to text-chat DTOs.
 *
 * @author kongweiguang
 */
public final class VoiceApiModels {
    private VoiceApiModels() {
    }

    /** Actionable redacted diagnostic item surfaced in {@code GET /api/v1/voice/status}. */
    public record VoiceStatusIssue(
            String code,
            String severity,
            String message,
            String hint) {
    }

    /** LiveKit signaling diagnostic sub-view. */
    public record LiveKitStatusView(
            boolean configured,
            boolean reachable,
            String url) {
    }

    /** Local/remote Speech (STT + TTS) diagnostic sub-view. */
    public record SpeechStatusView(
            boolean sttConfigured,
            boolean ttsConfigured,
            boolean reachable,
            String sttModel,
            String ttsModel,
            String ttsVoice) {
    }

    /** Active turn-pipeline descriptor sub-view. */
    public record PipelineStatusView(
            String vad,
            String eot,
            String profileId) {
    }

    /** Response body for {@code GET /api/v1/voice/status}. */
    public record VoiceStatusResponse(
            boolean enabled,
            boolean ready,
            LiveKitStatusView livekit,
            SpeechStatusView speech,
            PipelineStatusView pipeline,
            int activeSessions,
            int maxConcurrentSessions,
            List<VoiceStatusIssue> issues) {
    }

    /** Optional per-session parameters accepted by {@code POST /api/v1/voice/sessions}. */
    public record CreateVoiceSessionRequest(
            @Size(max = 32) String language,
            @Size(max = 128) String voice,
            @Size(max = 500) String greeting,
            @Size(max = 128) String avatarId) {
    }

    /**
     * Response body for {@code POST /api/v1/voice/sessions}.
     *
     * <p>Never includes {@code apiSecret}, {@code agentToken}, or speech credentials.
     */
    public record VoiceSessionCreatedResponse(
            String voiceSessionId,
            String roomName,
            String serverUrl,
            String participantToken,
            String participantIdentity,
            String agentIdentity,
            String profileId,
            String state,
            Instant expiresAt) {
    }

    /** Authoritative status snapshot returned by {@code GET /api/v1/voice/sessions/{voiceSessionId}}. */
    public record VoiceSessionStatusResponse(
            String voiceSessionId,
            String roomName,
            String state,
            String agentState,
            Instant createdAt,
            Instant lastActivityAt,
            String errorMessage) {
    }

    /** Response body for {@code POST /api/v1/voice/sessions/{voiceSessionId}/interrupt}. */
    public record VoiceInterruptResponse(
            String voiceSessionId,
            boolean interrupted) {
    }

    /** Request body for {@code POST /api/v1/voice/sessions/{voiceSessionId}/say}. */
    public record VoiceSayRequest(
            @NotBlank @Size(max = 4_000) String text,
            @Size(max = 16) String mode,
            Boolean interrupt) {
    }

    /** Response body for {@code POST /api/v1/voice/sessions/{voiceSessionId}/say}. */
    public record VoiceSayResponse(
            String voiceSessionId,
            String mode,
            boolean accepted) {
    }
}
