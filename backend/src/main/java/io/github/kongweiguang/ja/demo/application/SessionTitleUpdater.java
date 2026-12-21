/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.application;

import io.github.kongweiguang.ja.agent.application.AgentSession;
import io.github.kongweiguang.ja.agent.domain.session.SessionConflictException;
import io.github.kongweiguang.ja.agent.domain.session.SessionSnapshot;
import io.github.kongweiguang.ja.agent.domain.session.SessionStore;
import io.github.kongweiguang.ja.demo.domain.session.SessionTitle;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Optimistic-version updater for inferring a title only while the session still has the default.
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
     * <p>Title inference is auxiliary to the accepted run, so a metadata failure is contained and
     * logged by type only rather than rolling back already persisted conversation entries.
     */
    static void updateIfDefault(AgentSession session, SessionStore sessionStore, String prompt) {
        for (int attempt = 0; attempt < 8; attempt++) {
            SessionSnapshot snapshot = session.snapshot();
            if (snapshot.title() != null
                    && !snapshot.title().isBlank()
                    && !SessionTitle.DEFAULT.equals(snapshot.title())) {
                return;
            }
            try {
                sessionStore.updateMetadata(
                        session.key(), snapshot.version(),
                        SessionTitle.fromFirstPrompt(prompt).value(), snapshot.metadata());
                return;
            } catch (SessionConflictException conflict) {
                // A concurrent append advanced the version; reread and retry the metadata CAS.
            } catch (RuntimeException error) {
                LOGGER.warn("Could not update demo session title: {}", error.getClass().getSimpleName());
                return;
            }
        }
    }
}
