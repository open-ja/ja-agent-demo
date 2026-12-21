/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.application;

import io.github.kongweiguang.ja.agent.application.AgentSession;
import io.github.kongweiguang.ja.agent.domain.session.SessionConflictException;
import io.github.kongweiguang.ja.agent.domain.session.SessionSnapshot;
import io.github.kongweiguang.ja.agent.domain.session.SessionStore;
import io.github.kongweiguang.ja.ai.domain.error.JaErrorCode;
import io.github.kongweiguang.ja.ai.domain.error.JaException;
import io.github.kongweiguang.ja.demo.domain.session.SessionTitle;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Optimistic-version updater for inferring a title only while the session still has the default.
 *
 * <p>Callers must run this update <em>before</em> starting a prompt or structured run so the
 * metadata CAS never races a fast approval suspension whose open batch legally rejects later
 * metadata writes. The update is auxiliary and therefore never aborts the run.
 *
 * @author kongweiguang
 */
final class SessionTitleUpdater {
    private static final Logger LOGGER = LoggerFactory.getLogger(SessionTitleUpdater.class);

    /** Prevents instantiation of this static application policy. */
    private SessionTitleUpdater() {
    }

    /**
     * Retries metadata CAS against fresh snapshots without overwriting an explicit or newer title.
     *
     * <p>Because the default title must be inferred before the initial prompt commits, the retry
     * loop reads the latest snapshot before every attempt; conflicts caused by an already-opened
     * approval batch are treated as a benign no-op instead of logging a noisy warning.
     *
     * @param session session facade whose default title should be inferred
     * @param sessionStore durable store owning the metadata CAS
     * @param prompt first prompt or attachment-derived title source
     */
    static void updateIfDefault(AgentSession session, SessionStore sessionStore, String prompt) {
        SessionTitle inferred = SessionTitle.fromFirstPrompt(prompt);
        if (SessionTitle.DEFAULT.equals(inferred.value())) {
            return;
        }
        for (int attempt = 0; attempt < 8; attempt++) {
            SessionSnapshot snapshot = session.snapshot();
            if (snapshot.title() != null
                    && !snapshot.title().isBlank()
                    && !SessionTitle.DEFAULT.equals(snapshot.title())) {
                return;
            }
            if (sessionStore.findOpenBatch(session.key()).isPresent()) {
                return;
            }
            try {
                sessionStore.updateMetadata(
                        session.key(), snapshot.version(),
                        inferred.value(), snapshot.metadata());
                return;
            } catch (SessionConflictException conflict) {
                // A concurrent append advanced the version; reread and retry the metadata CAS.
            } catch (JaException conflict) {
                if (conflict.errorCode() == JaErrorCode.APPROVAL_CONFLICT) {
                    return;
                }
                LOGGER.warn("Could not update demo session title: {}", conflict.getClass().getSimpleName());
                return;
            } catch (RuntimeException error) {
                LOGGER.warn("Could not update demo session title: {}", error.getClass().getSimpleName());
                return;
            }
        }
    }
}
