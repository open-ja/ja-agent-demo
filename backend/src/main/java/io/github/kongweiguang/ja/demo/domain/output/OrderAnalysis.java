/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.domain.output;

import com.fasterxml.jackson.annotation.JsonFormat;
import com.fasterxml.jackson.core.JsonParser;
import com.fasterxml.jackson.databind.DeserializationContext;
import com.fasterxml.jackson.databind.JsonDeserializer;
import com.fasterxml.jackson.databind.JsonSerializer;
import com.fasterxml.jackson.databind.SerializerProvider;
import com.fasterxml.jackson.databind.annotation.JsonDeserialize;
import com.fasterxml.jackson.databind.annotation.JsonSerialize;
import java.io.IOException;
import java.math.BigDecimal;
import java.util.List;

/**
 * Structured order anomaly analysis exposed as a validated output-contract record.
 *
 * <p>The {@code amount} field is serialized as a plain decimal string (via {@link
 * BigDecimal#toPlainString()}) so JavaScript {@code JSON.parse()} never loses precision on large
 * decimals such as {@code 9007199254740993.01}. Deserialization accepts BOTH JSON numbers and JSON
 * strings from LLMs, preserving exact scale.
 *
 * @author kongweiguang
 * @param orderId order identifier
 * @param status observed or recommended order status
 * @param amount order amount with exact decimal precision, serialized as a plain string
 * @param risks identified anomaly or risk descriptions
 */
public record OrderAnalysis(
        String orderId,
        String status,
        @JsonSerialize(using = PlainBigDecimalSerializer.class)
        @JsonDeserialize(using = FlexBigDecimalDeserializer.class)
        @JsonFormat(shape = JsonFormat.Shape.STRING)
        BigDecimal amount,
        List<String> risks) {

    /**
     * Serializes a {@link BigDecimal} as a plain decimal string, never scientific notation.
     *
     * <p>Using {@link BigDecimal#toPlainString()} guarantees the JSON output is a quoted string
     * like {@code "9007199254740993.01"} rather than a JSON number that JavaScript would round.
     */
    public static final class PlainBigDecimalSerializer extends JsonSerializer<BigDecimal> {
        @Override
        public void serialize(
                BigDecimal value, com.fasterxml.jackson.core.JsonGenerator gen,
                SerializerProvider serializers) throws IOException {
            if (value == null) {
                gen.writeNull();
            } else {
                gen.writeString(value.toPlainString());
            }
        }
    }

    /**
     * Deserializes a {@link BigDecimal} from either a JSON number or a JSON string.
     *
     * <p>LLMs may emit {@code "amount": 128.00} (number) or {@code "amount": "128.00"} (string);
     * both are accepted and parsed via {@link BigDecimal#BigDecimal(String)} to preserve exact
     * scale without going through {@code double}.
     */
    public static final class FlexBigDecimalDeserializer extends JsonDeserializer<BigDecimal> {
        @Override
        public BigDecimal deserialize(JsonParser parser, DeserializationContext context)
                throws IOException {
            String text = parser.getValueAsString();
            if (text == null) {
                return null;
            }
            return new BigDecimal(text.trim());
        }
    }
}
