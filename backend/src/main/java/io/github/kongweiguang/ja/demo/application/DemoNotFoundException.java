/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.application;

/**
 * Safe application-level absence signal translated to an RFC 7807 404 response.
 *
 * @author kongweiguang
 */
public final class DemoNotFoundException extends RuntimeException {
    /** Creates an absence signal with a non-sensitive resource description. */
    public DemoNotFoundException(String message) {
        super(message);
    }
}
