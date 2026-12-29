/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.voice;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.List;
import org.junit.jupiter.api.Test;

/**
 * Unit tests for {@link SpokenTextSanitizer} covering cross-chunk Markdown formatting, code
 * blocks, links, headings, tables, and Chinese punctuation preservation.
 *
 * @author kongweiguang
 */
class SpokenTextSanitizerTest {

    /** Strips bold, headings, list bullets, links, and inline code even when split mid-token. */
    @Test
    void sanitizesMarkdownSplitAcrossArbitraryTokenChunks() {
        SpokenTextSanitizer sanitizer = new SpokenTextSanitizer();
        List<String> chunks = List.of(
                "#", "# 订单", "查询结果\n",
                "- 订单号：", "`", "ORD-1001", "`", "，金额为 *", "*99.50*", "* 元。\n",
                "- 查看详情请访问 [订单", "详情页](https://example.com/orders/1001)", "。\n",
                "> 提示：请保持", "网络畅通。");

        StringBuilder spoken = new StringBuilder();
        for (String chunk : chunks) {
            spoken.append(sanitizer.feed(chunk));
        }
        spoken.append(sanitizer.flush());

        String result = spoken.toString();
        assertThat(result)
                .contains("订单查询结果")
                .contains("订单号：ORD-1001，金额为 99.50 元。")
                .contains("订单详情页。")
                .contains("提示：请保持网络畅通。")
                .doesNotContain("##")
                .doesNotContain("**")
                .doesNotContain("`")
                .doesNotContain("https://")
                .doesNotContain("[")
                .doesNotContain("]")
                .doesNotContain("> ");
    }

    /** Suppresses fenced code blocks completely even when the triple backticks arrive one by one. */
    @Test
    void suppressesFencedCodeBlocksSplitAcrossChunks() {
        SpokenTextSanitizer sanitizer = new SpokenTextSanitizer();
        List<String> chunks = List.of(
                "下面是一段示例代码：\n",
                "`", "`", "`java\n",
                "System.out.println(\"hello\");\n",
                "`", "`", "`\n",
                "以上就是全部说明。");

        StringBuilder spoken = new StringBuilder();
        for (String chunk : chunks) {
            spoken.append(sanitizer.feed(chunk));
        }
        spoken.append(sanitizer.flush());

        assertThat(spoken.toString())
                .contains("下面是一段示例代码：")
                .contains("以上就是全部说明。")
                .doesNotContain("System.out.println")
                .doesNotContain("```");
    }

    /** Cleans Markdown table separator rows and pipe characters while preserving natural text. */
    @Test
    void stripsTableDividersAndPreservesIdentifiersAndRanges() {
        SpokenTextSanitizer sanitizer = new SpokenTextSanitizer();
        String input = "| 项目 | 数值 |\n|---|---|\n| 延迟 | 1~3 秒 |\n工具名 query_order 已完成。";
        String result = sanitizer.feed(input) + sanitizer.flush();

        assertThat(result)
                .contains("项目")
                .contains("数值")
                .contains("1~3 秒")
                .contains("query_order")
                .doesNotContain("|")
                .doesNotContain("---");
    }

    /** Resets internal fenced state cleanly after a DraftReset retry boundary. */
    @Test
    void resetClearsBufferedState() {
        SpokenTextSanitizer sanitizer = new SpokenTextSanitizer();
        sanitizer.feed("```json\n{\"partial\":");
        sanitizer.reset();
        String result = sanitizer.feed("你好，请问有什么需要帮忙？") + sanitizer.flush();
        assertThat(result).isEqualTo("你好，请问有什么需要帮忙？");
    }

    /** Rewrites line-start numbered lists without leaving dangling periods while preserving decimals. */
    @Test
    void rewritesNumberedListsCleanlyWithoutCorruptingDecimals() {
        String input = "你可以尝试：\n1. 重启服务\n2. 检查网络\n3) 联系支持\n3.14 是圆周率。";

        String whole = sanitizeWhole(input);
        String charByChar = sanitizeCharByChar(input);

        for (String result : List.of(whole, charByChar)) {
            assertThat(result)
                    .contains("你可以尝试：")
                    .contains("1、重启服务")
                    .contains("2、检查网络")
                    .contains("3、联系支持")
                    .contains("3.14 是圆周率。")
                    .doesNotContain("1.")
                    .doesNotContain("2.")
                    .doesNotContain("3)");
        }
    }

    /** Preserves line-start bold-italic text while still stripping genuine horizontal rule lines. */
    @Test
    void preservesLineStartBoldItalicAndStripsOnlyPureHorizontalRules() {
        String input = "***bold-italic***\n---\n***\n___\n下一行正文。";

        String whole = sanitizeWhole(input);
        String charByChar = sanitizeCharByChar(input);

        for (String result : List.of(whole, charByChar)) {
            assertThat(result)
                    .contains("bold-italic")
                    .contains("下一行正文。")
                    .doesNotContain("***")
                    .doesNotContain("---")
                    .doesNotContain("___");
        }
    }

    /** Preserves standalone multiplication asterisks while stripping Markdown italic markers. */
    @Test
    void preservesStandaloneMathAsteriskAndStripsItalicDelimiters() {
        String input = "计算结果：3 * 4 = 12，注意 *重点内容*。";

        String whole = sanitizeWhole(input);
        String charByChar = sanitizeCharByChar(input);

        for (String result : List.of(whole, charByChar)) {
            assertThat(result)
                    .contains("3 * 4 = 12")
                    .contains("重点内容")
                    .doesNotContain("*重点内容*");
        }
    }

    /** Strips bare HTTP(S) URLs outside inline code even when split across token chunks. */
    @Test
    void stripsBareUrlsOutsideInlineCode() {
        String input = "请访问 https://example.com/foo/bar?a=1 查看详情，本地地址 http://127.0.0.1:8080/health，代码内保留 `https://keep.example.com/ok`。";

        String whole = sanitizeWhole(input);
        String charByChar = sanitizeCharByChar(input);

        for (String result : List.of(whole, charByChar)) {
            assertThat(result)
                    .contains("请访问")
                    .contains("查看详情")
                    .contains("https://keep.example.com/ok")
                    .doesNotContain("https://example.com/foo")
                    .doesNotContain("http://127.0.0.1:8080");
        }
    }

    private static String sanitizeWhole(String input) {
        SpokenTextSanitizer sanitizer = new SpokenTextSanitizer();
        return sanitizer.feed(input) + sanitizer.flush();
    }

    private static String sanitizeCharByChar(String input) {
        SpokenTextSanitizer sanitizer = new SpokenTextSanitizer();
        StringBuilder out = new StringBuilder();
        for (int i = 0; i < input.length(); i++) {
            out.append(sanitizer.feed(String.valueOf(input.charAt(i))));
        }
        out.append(sanitizer.flush());
        return out.toString();
    }
}
