/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.voice;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.github.kongweiguang.livekit.rtc.Room;
import io.github.kongweiguang.livekit.rtc.data.DataPacketKind;
import io.github.kongweiguang.livekit.rtc.data.DataPublishOptions;
import java.nio.charset.StandardCharsets;
import java.util.Objects;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Best-effort non-blocking publisher for {@code ja.voice.event} v1 LiveKit reliable data packets.
 *
 * <p>Surfaces Ja tool execution status, HITL suspension notices, error alerts, and future avatar
 * performance cues to the browser UI without ever blocking or failing speech generation if data
 * delivery fails or the room disconnects mid-turn.
 *
 * @author kongweiguang
 */
@FunctionalInterface
public interface VoiceEventPublisher {
    /** Stable LiveKit data-packet topic shared by backend and frontend. */
    String TOPIC = "ja.voice.event";
    /** Wire schema version. */
    int VERSION = 1;

    /** Publishes one structured voice event asynchronously; implementations must never throw. */
    void publish(VoiceEventPayload payload);

    /** Returns a no-op publisher for offline tests or disconnected sessions. */
    static VoiceEventPublisher noop() {
        return payload -> {
            // Intentionally no-op.
        };
    }

    /** Creates a best-effort publisher writing reliable data packets to a connected LiveKit room. */
    static VoiceEventPublisher forRoom(Room room) {
        Objects.requireNonNull(room, "room");
        return new RoomVoiceEventPublisher(room);
    }

    /**
     * Wire payload for the {@value #TOPIC} channel matching the frozen v1 schema.
     */
    @JsonInclude(JsonInclude.Include.NON_NULL)
    record VoiceEventPayload(
            int v,
            String type,
            String turnId,
            long timestampMs,
            String toolCallId,
            String toolName,
            String status,
            String summary,
            String cue) {
        public VoiceEventPayload {
            if (v <= 0) {
                v = VERSION;
            }
            Objects.requireNonNull(type, "type");
        }

        /** Creates a {@code tool.start} event. */
        public static VoiceEventPayload toolStart(
                String turnId, String toolCallId, String toolName, String summary) {
            return new VoiceEventPayload(
                    VERSION,
                    "tool.start",
                    turnId,
                    System.currentTimeMillis(),
                    toolCallId,
                    toolName,
                    "running",
                    summary,
                    "thinking");
        }

        /** Creates a {@code tool.end} event. */
        public static VoiceEventPayload toolEnd(
                String turnId, String toolCallId, String toolName, boolean failed, String summary) {
            return new VoiceEventPayload(
                    VERSION,
                    "tool.end",
                    turnId,
                    System.currentTimeMillis(),
                    toolCallId,
                    toolName,
                    failed ? "failed" : "succeeded",
                    summary,
                    failed ? "alert" : "nod");
        }

        /** Creates a {@code run.suspended} notice for HITL / unknown-outcome stops. */
        public static VoiceEventPayload runSuspended(String turnId, String summary) {
            return new VoiceEventPayload(
                    VERSION,
                    "run.suspended",
                    turnId,
                    System.currentTimeMillis(),
                    null,
                    null,
                    "suspended",
                    summary,
                    "alert");
        }

        /** Creates a {@code run.error} notice for failed voice runs. */
        public static VoiceEventPayload runError(String turnId, String summary) {
            return new VoiceEventPayload(
                    VERSION,
                    "run.error",
                    turnId,
                    System.currentTimeMillis(),
                    null,
                    null,
                    "failed",
                    summary,
                    "alert");
        }

        /** Creates a lightweight {@code avatar.cue} hint for visual stage / future avatar rigs. */
        public static VoiceEventPayload avatarCue(String turnId, String cue) {
            return new VoiceEventPayload(
                    VERSION,
                    "avatar.cue",
                    turnId,
                    System.currentTimeMillis(),
                    null,
                    null,
                    null,
                    null,
                    cue);
        }
    }

    /** LiveKit {@link Room} implementation isolating serialization and transport errors. */
    final class RoomVoiceEventPublisher implements VoiceEventPublisher {
        private static final Logger LOGGER = LoggerFactory.getLogger(RoomVoiceEventPublisher.class);
        private static final ObjectMapper JSON = new ObjectMapper();
        private static final DataPublishOptions PUBLISH_OPTIONS = DataPublishOptions.builder()
                .kind(DataPacketKind.RELIABLE)
                .topic(TOPIC)
                .build();

        private final Room room;

        RoomVoiceEventPublisher(Room room) {
            this.room = Objects.requireNonNull(room, "room");
        }

        @Override
        public void publish(VoiceEventPayload payload) {
            if (payload == null || !room.isConnected()) {
                return;
            }
            byte[] bytes;
            try {
                bytes = JSON.writeValueAsString(payload).getBytes(StandardCharsets.UTF_8);
            } catch (JsonProcessingException error) {
                LOGGER.debug("Failed to serialize voice event {}: {}",
                        payload.type(), error.getClass().getSimpleName());
                return;
            }
            try {
                room.localParticipant().publishData(bytes, PUBLISH_OPTIONS)
                        .whenComplete((ignored, failure) -> {
                            if (failure != null) {
                                LOGGER.debug("Best-effort voice event {} publish failed: {}",
                                        payload.type(), failure.getMessage());
                            }
                        });
            } catch (RuntimeException failure) {
                LOGGER.debug("Best-effort voice event {} skipped: {}",
                        payload.type(), failure.getMessage());
            }
        }
    }
}
