/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.application;

import io.github.kongweiguang.ja.agent.application.AgentSession;
import io.github.kongweiguang.ja.agent.domain.session.AgentStore;
import io.github.kongweiguang.ja.agent.domain.session.SessionConflictException;
import io.github.kongweiguang.ja.agent.domain.session.SessionSnapshot;
import io.github.kongweiguang.ja.ai.domain.error.JaErrorCode;
import io.github.kongweiguang.ja.ai.domain.error.JaException;
import io.github.kongweiguang.ja.demo.domain.session.SessionTitle;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Optimistic-version updater inferring a title before a run starts when still at the default.
 *
 * <p>Updating prior to {@code session.start(...)} prevents metadata CAS contention with fast
 * suspensions or run-start commits. Failures remain benign so title inference never blocks a run.
 *
 * @author kongweiguang
 */
final class SessionTitleUpdater {
    private static final Logger LOGGER = LoggerFactory.getLogger(SessionTitleUpdater.class);

    /** Prevents instantiation of this static helper. */
    private SessionTitleUpdater() {
    }

    /** Retries metadata CAS while the session still holds the default title. */
    static void updateIfDefault(AgentSession session, AgentStore store, String prompt) {
        SessionTitle inferred = SessionTitle.fromFirstPrompt(prompt);
        if (SessionTitle.DEFAULT.equals(inferred.value())) {
            return;
        }
        for (int attempt = 0; attempt < 8; attempt++) {
            SessionSnapshot snapshot = store.find(session.key()).orElse(null);
            if (snapshot == null) {
                return;
            }
            if (snapshot.title() != null
                    && !snapshot.title().isBlank()
                    && !SessionTitle.DEFAULT.equals(snapshot.title())) {
                return;
            }
            if (snapshot.activeRunId() != null) {
                return;
            }
            try {
                store.updateMetadata(
                        session.key(), snapshot.version(),
                        inferred.value(), snapshot.metadata());
                return;
            } catch (SessionConflictException conflict) {
                // Concurrent write advanced the version; reread and retry.
            } catch (JaException conflict) {
                if (conflict.errorCode() == JaErrorCode.SUSPENSION_CONFLICT) {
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
