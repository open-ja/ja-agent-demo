/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.interfaces.web;

import io.github.kongweiguang.ja.ai.domain.json.JsonArray;
import io.github.kongweiguang.ja.ai.domain.json.JsonBoolean;
import io.github.kongweiguang.ja.ai.domain.json.JsonNull;
import io.github.kongweiguang.ja.ai.domain.json.JsonNumber;
import io.github.kongweiguang.ja.ai.domain.json.JsonObject;
import io.github.kongweiguang.ja.ai.domain.json.JsonString;
import io.github.kongweiguang.ja.ai.domain.json.JsonValue;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Converts Ja's sealed domain JSON into ordinary Jackson-friendly Java values.
 *
 * @author kongweiguang
 */
final class JsonViews {
    /** Prevents instantiation of this conversion holder. */
    private JsonViews() {
    }

    /** Recursively converts objects and arrays without exposing their {@code fields}/{@code values} wrappers. */
    static Object toJava(JsonValue value) {
        if (value == null || value instanceof JsonNull) {
            return null;
        }
        if (value instanceof JsonString string) {
            return string.value();
        }
        if (value instanceof JsonNumber number) {
            return number.value();
        }
        if (value instanceof JsonBoolean bool) {
            return bool.value();
        }
        if (value instanceof JsonArray array) {
            List<Object> result = new ArrayList<>(array.values().size());
            array.values().forEach(item -> result.add(toJava(item)));
            return Collections.unmodifiableList(result);
        }
        if (value instanceof JsonObject object) {
            Map<String, Object> result = new LinkedHashMap<>();
            object.fields().forEach((key, item) -> result.put(key, toJava(item)));
            return result;
        }
        throw new IllegalArgumentException("Unsupported domain JSON value");
    }
}
