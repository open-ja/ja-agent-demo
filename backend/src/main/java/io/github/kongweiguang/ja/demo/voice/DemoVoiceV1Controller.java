/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.voice;

import io.github.kongweiguang.ja.demo.application.DemoOperatorContext;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoOperatorPrincipalResolver;
import io.github.kongweiguang.ja.demo.voice.VoiceApiModels.CreateVoiceSessionRequest;
import io.github.kongweiguang.ja.demo.voice.VoiceApiModels.VoiceInterruptResponse;
import io.github.kongweiguang.ja.demo.voice.VoiceApiModels.VoiceSayRequest;
import io.github.kongweiguang.ja.demo.voice.VoiceApiModels.VoiceSayResponse;
import io.github.kongweiguang.ja.demo.voice.VoiceApiModels.VoiceSessionCreatedResponse;
import io.github.kongweiguang.ja.demo.voice.VoiceApiModels.VoiceSessionStatusResponse;
import io.github.kongweiguang.ja.demo.voice.VoiceApiModels.VoiceStatusResponse;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.Valid;
import java.util.Objects;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

/**
 * Dedicated REST controller for the LiveKit digital-human voice mode under {@code /api/v1/voice}.
 *
 * <p>Completely separated from text-chat controllers; reuses {@link DemoOperatorPrincipalResolver}
 * for operator isolation and {@link io.github.kongweiguang.ja.demo.interfaces.web.GlobalExceptionHandler}
 * for uniform RFC 7807 {@code application/problem+json} error responses.
 *
 * @author kongweiguang
 */
@RestController
@RequestMapping("/api/v1/voice")
public class DemoVoiceV1Controller {
    private final VoiceSessionManager sessionManager;
    private final DemoOperatorPrincipalResolver principalResolver;

    public DemoVoiceV1Controller(
            VoiceSessionManager sessionManager,
            DemoOperatorPrincipalResolver principalResolver) {
        this.sessionManager = Objects.requireNonNull(sessionManager, "sessionManager");
        this.principalResolver = Objects.requireNonNull(principalResolver, "principalResolver");
    }

    /** Returns redacted diagnostic readiness for LiveKit, Speech, and turn-handling pipeline. */
    @GetMapping("/status")
    public ResponseEntity<VoiceStatusResponse> status() {
        return ResponseEntity.ok()
                .header(HttpHeaders.CACHE_CONTROL, CacheControl.noStore().getHeaderValue())
                .body(sessionManager.status());
    }

    /** Connects the Java voice agent to a fresh LiveKit room and issues a short-lived user token. */
    @PostMapping("/sessions")
    public ResponseEntity<VoiceSessionCreatedResponse> createSession(
            @Valid @RequestBody(required = false) CreateVoiceSessionRequest body,
            HttpServletRequest request) {
        DemoOperatorContext operator = principalResolver.resolve(request);
        VoiceSessionCreatedResponse created = sessionManager.createSession(body, operator);
        return ResponseEntity.status(HttpStatus.CREATED)
                .header(HttpHeaders.CACHE_CONTROL, CacheControl.noStore().getHeaderValue())
                .body(created);
    }

    /** Queries authoritative state for one owned voice session. */
    @GetMapping("/sessions/{voiceSessionId}")
    public ResponseEntity<VoiceSessionStatusResponse> getSession(
            @PathVariable String voiceSessionId,
            HttpServletRequest request) {
        DemoOperatorContext operator = principalResolver.resolve(request);
        return ResponseEntity.ok()
                .header(HttpHeaders.CACHE_CONTROL, CacheControl.noStore().getHeaderValue())
                .body(sessionManager.getSession(voiceSessionId, operator));
    }

    /** Actively interrupts current agent playback and cancels any in-flight Ja run. */
    @PostMapping("/sessions/{voiceSessionId}/interrupt")
    public ResponseEntity<VoiceInterruptResponse> interrupt(
            @PathVariable String voiceSessionId,
            HttpServletRequest request) {
        DemoOperatorContext operator = principalResolver.resolve(request);
        return ResponseEntity.accepted()
                .body(sessionManager.interrupt(voiceSessionId, operator));
    }

    /** Injects text into the voice session in {@code chat} (Ja Agent) or {@code echo} (direct TTS) mode. */
    @PostMapping("/sessions/{voiceSessionId}/say")
    public ResponseEntity<VoiceSayResponse> say(
            @PathVariable String voiceSessionId,
            @Valid @RequestBody VoiceSayRequest body,
            HttpServletRequest request) {
        DemoOperatorContext operator = principalResolver.resolve(request);
        boolean interruptFirst = Boolean.TRUE.equals(body.interrupt());
        return ResponseEntity.accepted()
                .body(sessionManager.say(
                        voiceSessionId, body.text(), body.mode(), interruptFirst, operator));
    }

    /** Idempotently terminates and reclaims one owned voice session. */
    @DeleteMapping("/sessions/{voiceSessionId}")
    public ResponseEntity<Void> deleteSession(
            @PathVariable String voiceSessionId,
            HttpServletRequest request) {
        DemoOperatorContext operator = principalResolver.resolve(request);
        sessionManager.deleteSession(voiceSessionId, operator);
        return ResponseEntity.noContent().build();
    }
}
