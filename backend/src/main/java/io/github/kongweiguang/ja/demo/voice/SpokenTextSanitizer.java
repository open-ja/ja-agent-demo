/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.voice;

/**
 * Streaming incremental Markdown sanitizer that prepares LLM token deltas for natural TTS speech.
 *
 * <p>Handles formatting markers split arbitrarily across delta chunks (fenced code blocks
 * {@code ```}, inline code backticks, bold/italic/strikethrough {@code **}/{@code __}/{@code ~~},
 * headings {@code # }, list prefixes, blockquotes, Markdown links {@code [label](url)}, images,
 * and table dividers) while preserving natural Chinese/English prose, punctuation, and decimals.
 *
 * <p>Not thread-safe; one instance is owned per voice turn stream.
 *
 * @author kongweiguang
 */
public final class SpokenTextSanitizer {
    private static final int MAX_LINK_BUFFER = 512;
    private static final int MAX_LIST_NUMBER_DIGITS = 4;
    private static final int MAX_HR_BUFFER = 256;

    private final StringBuilder pending = new StringBuilder();
    private boolean atLineStart = true;
    private boolean inFencedCode;
    private boolean skippingFenceLanguage;
    private boolean inInlineCode;
    private boolean skippingUrl;
    private boolean lastEmittedSpace;
    private boolean hasEmittedAnyChar;

    /** Feeds one streaming token delta and returns the sanitized text safe to speak immediately. */
    public String feed(String delta) {
        if (delta == null || delta.isEmpty()) {
            return "";
        }
        pending.append(delta);
        return drain(false);
    }

    /** Flushes any buffered trailing characters at end-of-stream. */
    public String flush() {
        return drain(true);
    }

    /** Resets internal state after a {@code DraftReset} retry boundary. */
    public void reset() {
        pending.setLength(0);
        atLineStart = true;
        inFencedCode = false;
        skippingFenceLanguage = false;
        inInlineCode = false;
        skippingUrl = false;
        lastEmittedSpace = false;
        hasEmittedAnyChar = false;
    }

    /**
     * Incrementally drains buffered characters into natural spoken text, holding back only the
     * minimal lookahead needed to disambiguate Markdown prefixes, horizontal rules, numbered list
     * items, emphasis markers, links, and bare HTTP(S) URLs split across streaming chunks.
     */
    private String drain(boolean eof) {
        StringBuilder out = new StringBuilder(pending.length());
        int i = 0;
        int len = pending.length();

        while (i < len) {
            if (skippingUrl) {
                char u = pending.charAt(i);
                if (isUrlChar(u)) {
                    i++;
                    continue;
                }
                skippingUrl = false;
                // Re-process the terminating character normally (whitespace, newline, CJK punctuation).
                continue;
            }

            if (inFencedCode) {
                if (skippingFenceLanguage) {
                    int nl = indexOfNewline(pending, i);
                    if (nl < 0) {
                        i = len;
                        break;
                    }
                    skippingFenceLanguage = false;
                    i = nl + 1;
                    atLineStart = true;
                    continue;
                }
                if (pending.charAt(i) == '`') {
                    int run = countRun(pending, i, '`');
                    if (run >= 3) {
                        inFencedCode = false;
                        i += run;
                        // Skip trailing spaces on closing fence line
                        while (i < len && (pending.charAt(i) == ' ' || pending.charAt(i) == '\t')) {
                            i++;
                        }
                        if (i < len && (pending.charAt(i) == '\n' || pending.charAt(i) == '\r')) {
                            i++;
                            atLineStart = true;
                        }
                        continue;
                    }
                    if (!eof && i + run == len) {
                        break; // Wait for possible third backtick
                    }
                }
                i++;
                continue;
            }

            char c = pending.charAt(i);

            // Handle line-start Markdown prefixes: headings (#), blockquotes (>), numbered lists,
            // horizontal rules (---, ***, ___), unordered bullets (-, *, +), and table separator rows.
            if (atLineStart) {
                if (c == ' ' || c == '\t') {
                    i++;
                    continue;
                }
                if (c == '\n' || c == '\r') {
                    i++;
                    continue;
                }
                if (c == '#') {
                    int hashes = countRun(pending, i, '#');
                    if (!eof && i + hashes == len) {
                        break;
                    }
                    if (i + hashes < len && pending.charAt(i + hashes) == ' ') {
                        i += hashes + 1;
                        atLineStart = false;
                        continue;
                    }
                }
                if (c == '>') {
                    if (!eof && i + 1 == len) {
                        break;
                    }
                    i++;
                    if (i < len && pending.charAt(i) == ' ') {
                        i++;
                    }
                    atLineStart = false;
                    continue;
                }
                if (c >= '0' && c <= '9') {
                    int digitsEnd = i;
                    while (digitsEnd < len
                            && digitsEnd - i <= MAX_LIST_NUMBER_DIGITS
                            && pending.charAt(digitsEnd) >= '0'
                            && pending.charAt(digitsEnd) <= '9') {
                        digitsEnd++;
                    }
                    int digitCount = digitsEnd - i;
                    if (digitCount <= MAX_LIST_NUMBER_DIGITS) {
                        if (!eof && digitsEnd == len) {
                            break; // Wait to check for '.' or ')'
                        }
                        if (digitsEnd < len
                                && (pending.charAt(digitsEnd) == '.'
                                        || pending.charAt(digitsEnd) == ')')) {
                            if (!eof && digitsEnd + 1 == len) {
                                break; // Wait to distinguish "1. item" from decimals like "1.5"
                            }
                            if (digitsEnd + 1 < len
                                    && isHorizontalWhitespace(pending.charAt(digitsEnd + 1))) {
                                // Rewrite "1. " / "2) " to "1、" so sentence tokenizers never
                                // attach a dangling "1." onto the preceding sentence.
                                for (int d = i; d < digitsEnd; d++) {
                                    emitChar(out, pending.charAt(d));
                                }
                                emitChar(out, '、');
                                i = digitsEnd + 2;
                                while (i < len && isHorizontalWhitespace(pending.charAt(i))) {
                                    i++;
                                }
                                atLineStart = false;
                                continue;
                            }
                        }
                    }
                }
                if (c == '-' || c == '*' || c == '+' || c == '_') {
                    int run = countRun(pending, i, c);
                    if (!eof && i + run == len && run < 3) {
                        break; // Could be "**bold**", "***bold-italic***", "---", or "- item"
                    }
                    if (run >= 3 && (c == '-' || c == '*' || c == '_')) {
                        // Only treat as a horizontal rule when the ENTIRE line consists of the
                        // same rule char and horizontal whitespace; never delete "***bold-italic***".
                        int scan = i + run;
                        boolean onlyRuleChars = true;
                        int nl = -1;
                        while (scan < len) {
                            char sc = pending.charAt(scan);
                            if (sc == '\n') {
                                nl = scan;
                                break;
                            }
                            if (sc != c && sc != ' ' && sc != '\t' && sc != '\r') {
                                onlyRuleChars = false;
                                break;
                            }
                            scan++;
                        }
                        if (onlyRuleChars) {
                            if (nl >= 0) {
                                i = nl + 1;
                                continue;
                            }
                            if (eof) {
                                i = len;
                                continue;
                            }
                            if (len - i < MAX_HR_BUFFER) {
                                break; // Wait for newline or non-rule text
                            }
                        }
                    }
                    if (c != '_' && run == 1 && i + 1 < len && pending.charAt(i + 1) == ' ') {
                        i += 2;
                        atLineStart = false;
                        continue;
                    }
                }
                if (c == '|') {
                    int nl = indexOfNewline(pending, i);
                    if (nl < 0 && !eof && len - i < 120) {
                        // Inspect whether this line is a Markdown table separator (|---|---|)
                        if (isPotentialTableSeparatorPrefix(pending, i, len)) {
                            break;
                        }
                    }
                    if (nl >= 0 && isTableSeparatorLine(pending, i, nl)) {
                        i = nl + 1;
                        continue;
                    }
                    if (eof && isTableSeparatorLine(pending, i, len)) {
                        i = len;
                        continue;
                    }
                }
                atLineStart = false;
            }

            // Backticks: fenced code block (```) or inline code (`)
            if (c == '`') {
                int run = countRun(pending, i, '`');
                if (!eof && i + run == len && run < 3) {
                    break; // Wait to distinguish ` vs ```
                }
                if (run >= 3) {
                    inFencedCode = true;
                    skippingFenceLanguage = true;
                    inInlineCode = false;
                    i += run;
                    continue;
                }
                inInlineCode = !inInlineCode;
                i += run;
                continue;
            }

            if (inInlineCode) {
                emitChar(out, c);
                if (c == '\n') {
                    inInlineCode = false;
                    atLineStart = true;
                }
                i++;
                continue;
            }

            // Bare HTTP/HTTPS URLs outside inline code: omit so TTS never spells raw URLs aloud.
            if (c == 'h' || c == 'H') {
                int urlMatch = matchHttpSchemePrefix(pending, i, len);
                if (urlMatch > 0) {
                    skippingUrl = true;
                    i += urlMatch;
                    continue;
                }
                if (urlMatch == 0 && !eof) {
                    break; // Partial prefix of "http://" or "https://" at end of chunk
                }
            }

            // Markdown images ![alt](url) and links [label](url)
            if ((c == '!' && (i + 1 == len || pending.charAt(i + 1) == '[')) || c == '[') {
                if (c == '!' && !eof && i + 1 == len) {
                    break;
                }
                int bracketStart = (c == '!') ? i + 1 : i;
                int closeBracket = indexOfChar(pending, bracketStart + 1, ']');
                if (closeBracket < 0) {
                    if (!eof && len - i < MAX_LINK_BUFFER) {
                        break;
                    }
                } else {
                    if (closeBracket + 1 == len) {
                        if (!eof) {
                            break; // Might be followed by '('
                        }
                    } else if (pending.charAt(closeBracket + 1) == '(') {
                        int closeParen = indexOfChar(pending, closeBracket + 2, ')');
                        if (closeParen < 0) {
                            if (!eof && len - i < MAX_LINK_BUFFER) {
                                break;
                            }
                        } else {
                            // Emit only the link/image label text without the URL.
                            for (int k = bracketStart + 1; k < closeBracket; k++) {
                                emitChar(out, pending.charAt(k));
                            }
                            i = closeParen + 1;
                            continue;
                        }
                    }
                }
            }

            // Emphasis / strikethrough markers: **, __, ~~, *
            if (c == '*' || c == '_' || c == '~') {
                int run = countRun(pending, i, c);
                if (!eof && i + run == len && run < 2) {
                    break;
                }
                if (run >= 2) {
                    i += run;
                    continue;
                }
                if (c == '*') {
                    // Preserve standalone multiplication operators surrounded by whitespace (e.g. "3 * 4 = 12"),
                    // while stripping Markdown italic delimiters ("*italic*").
                    boolean surroundedByWhitespace = lastEmittedSpace
                            && i + 1 < len
                            && Character.isWhitespace(pending.charAt(i + 1));
                    if (surroundedByWhitespace) {
                        emitChar(out, c);
                    }
                    i++;
                    continue;
                }
                // Preserve single '_' (snake_case identifiers) and single '~' (ranges like 1~3).
                emitChar(out, c);
                i++;
                continue;
            }

            // Markdown table pipe separators inside table rows
            if (c == '|') {
                emitSpace(out);
                i++;
                continue;
            }

            if (c == '\r') {
                i++;
                continue;
            }
            if (c == '\n') {
                emitSpace(out);
                atLineStart = true;
                i++;
                continue;
            }

            emitChar(out, c);
            i++;
        }

        if (i > 0) {
            pending.delete(0, i);
        }
        return out.toString();
    }

    private void emitChar(StringBuilder out, char c) {
        if (c == ' ' || c == '\t') {
            emitSpace(out);
            return;
        }
        out.append(c);
        lastEmittedSpace = false;
        hasEmittedAnyChar = true;
    }

    private void emitSpace(StringBuilder out) {
        if (!lastEmittedSpace && hasEmittedAnyChar) {
            out.append(' ');
            lastEmittedSpace = true;
        }
    }

    private static int countRun(CharSequence seq, int start, char target) {
        int end = start;
        int len = seq.length();
        while (end < len && seq.charAt(end) == target) {
            end++;
        }
        return end - start;
    }

    private static int indexOfChar(CharSequence seq, int start, char target) {
        int len = seq.length();
        for (int i = start; i < len; i++) {
            if (seq.charAt(i) == target) {
                return i;
            }
        }
        return -1;
    }

    private static int indexOfNewline(CharSequence seq, int start) {
        int len = seq.length();
        for (int i = start; i < len; i++) {
            if (seq.charAt(i) == '\n') {
                return i;
            }
        }
        return -1;
    }

    private static boolean isPotentialTableSeparatorPrefix(CharSequence seq, int start, int end) {
        for (int i = start; i < end; i++) {
            char c = seq.charAt(i);
            if (c != '|' && c != '-' && c != ':' && c != ' ' && c != '\t') {
                return false;
            }
        }
        return true;
    }

    private static boolean isHorizontalWhitespace(char c) {
        return c == ' ' || c == '\t';
    }

    /**
     * Checks whether {@code seq[start..len)} matches {@code http://} (returns 7), {@code https://}
     * (returns 8), a strict prefix of either scheme (returns 0), or neither (returns -1).
     */
    private static int matchHttpSchemePrefix(CharSequence seq, int start, int len) {
        int available = len - start;
        if (matchesCaseInsensitivePrefix(seq, start, "https://", Math.min(available, 8))) {
            return available >= 8 ? 8 : 0;
        }
        if (matchesCaseInsensitivePrefix(seq, start, "http://", Math.min(available, 7))) {
            return available >= 7 ? 7 : 0;
        }
        return -1;
    }

    private static boolean matchesCaseInsensitivePrefix(
            CharSequence seq, int start, String literal, int count) {
        for (int offset = 0; offset < count; offset++) {
            char actual = Character.toLowerCase(seq.charAt(start + offset));
            if (actual != literal.charAt(offset)) {
                return false;
            }
        }
        return true;
    }

    /** Stops URL stripping at whitespace, angle brackets, quotes, or non-ASCII (e.g. CJK) text. */
    private static boolean isUrlChar(char c) {
        return c > 0x20 && c <= 0x7E && c != '<' && c != '>' && c != '"';
    }

    private static boolean isTableSeparatorLine(CharSequence seq, int start, int end) {
        boolean hasDash = false;
        for (int i = start; i < end; i++) {
            char c = seq.charAt(i);
            if (c == '-') {
                hasDash = true;
            } else if (c != '|' && c != ':' && c != ' ' && c != '\t' && c != '\r') {
                return false;
            }
        }
        return hasDash;
    }
}
