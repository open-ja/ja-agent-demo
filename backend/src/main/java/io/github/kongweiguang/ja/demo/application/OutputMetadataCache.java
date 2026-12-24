/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.application;

import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Objects;
import java.util.function.Supplier;

/**
 * Bounded access-order cache for immutable terminal structured-output metadata.
 *
 * <p>Loads run under the small cache lock so concurrent session refreshes do not replay the same
 * durable journal; the fixed bound keeps old run revisions from accumulating indefinitely.
 *
 * @author kongweiguang
 */
final class OutputMetadataCache {
    static final int DEFAULT_CAPACITY = 512;

    /** Metadata value and whether all durable sources were read successfully. */
    record CacheableMeta(DemoRuntimeManager.StructuredOutputMeta value, boolean cacheable) {
        /** Rejects a missing metadata value before it reaches the cache or caller. */
        CacheableMeta {
            Objects.requireNonNull(value, "value");
        }
    }

    private final int capacity;
    private final LinkedHashMap<String, DemoRuntimeManager.StructuredOutputMeta> entries =
            new LinkedHashMap<>(16, 0.75f, true);

    /** Creates the cache with its production bound. */
    OutputMetadataCache() {
        this(DEFAULT_CAPACITY);
    }

    /** Creates a cache with a configurable positive bound for focused tests. */
    OutputMetadataCache(int capacity) {
        if (capacity < 1) {
            throw new IllegalArgumentException("capacity must be positive");
        }
        this.capacity = capacity;
    }

    /** Returns cached metadata or loads it under the cache lock, recording only complete results. */
    synchronized DemoRuntimeManager.StructuredOutputMeta getOrComputeIfCacheable(
            String key, Supplier<CacheableMeta> loader) {
        Objects.requireNonNull(key, "key");
        Objects.requireNonNull(loader, "loader");
        DemoRuntimeManager.StructuredOutputMeta cached = entries.get(key);
        if (cached != null) {
            return cached;
        }
        CacheableMeta loaded = Objects.requireNonNull(loader.get(), "loaded metadata");
        if (loaded.cacheable()) {
            entries.put(key, loaded.value());
            if (entries.size() > capacity) {
                String eldest = entries.keySet().iterator().next();
                entries.remove(eldest);
            }
        }
        return loaded.value();
    }

    /** Returns the current entry count for bounded-cache regression checks. */
    synchronized int size() {
        return entries.size();
    }
}
