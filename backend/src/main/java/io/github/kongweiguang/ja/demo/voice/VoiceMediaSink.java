/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.voice;

import io.github.kongweiguang.livekit.agents.roomio.RoomOptions;
import java.util.Objects;

/**
 * Pluggable media-output extension seam decoupling voice orchestration from the final LiveKit
 * media publisher.
 *
 * <p>In the current Direct Room phase, {@link #directRoom()} delegates audio output directly to
 * {@code livekit-agents-java}'s {@code RoomIO} ({@code ParticipantAudioOutput} at 24 kHz mono
 * PCM16 with synchronized transcription).
 *
 * <p><strong>Future server-side video digital-human integration:</strong> Avatar renderers such as
 * MuseTalk, Wav2Lip, or LiveTalking-style engines follow a shared contract — consume 16 kHz / 20 ms
 * PCM frames (cycling idle frames on silence and rendering lip-synced video frames during speech)
 * and publish synchronized audio/video into the same LiveKit {@code Room}. A future implementation
 * of this interface can wrap {@code AudioOutput}, feed frames into {@code livekit-rtc}'s
 * {@code AVSynchronizer} + {@code VideoSource} (calling {@code clearQueue()} on barge-in), and
 * publish the remote {@code VideoTrack} without modifying {@link JaVoiceLlmBridge} or
 * {@link VoiceSessionManager}.
 *
 * @author kongweiguang
 */
public interface VoiceMediaSink {
    /** Stable mode identifier reported for diagnostics (for example {@code "direct-room"}). */
    String mode();

    /** Returns whether this sink publishes a synchronized server-side video avatar track. */
    default boolean supportsVideoTrack() {
        return false;
    }

    /**
     * Allows the sink to customize {@link RoomOptions} for one voice session before
     * {@code AgentSession.start(...)} attaches {@code RoomIO}.
     */
    default RoomOptions customizeRoomOptions(RoomOptions baseOptions, String avatarId) {
        return Objects.requireNonNull(baseOptions, "baseOptions");
    }

    /** Returns the default Direct Room sink delegating directly to {@code RoomIO}. */
    static VoiceMediaSink directRoom() {
        return DirectRoomMediaSink.INSTANCE;
    }

    /** Stateless Direct Room implementation. */
    enum DirectRoomMediaSink implements VoiceMediaSink {
        INSTANCE;

        @Override
        public String mode() {
            return "direct-room";
        }
    }
}
