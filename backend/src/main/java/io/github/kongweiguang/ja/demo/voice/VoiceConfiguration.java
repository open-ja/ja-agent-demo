/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.voice;

import io.github.kongweiguang.ja.demo.application.DemoRuntimeManager;
import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

/**
 * Spring composition root for LiveKit digital-human voice beans.
 *
 * <p>Uses {@link ConditionalOnMissingBean} across all seams ({@link VoiceHealthProbe},
 * {@link VoiceMediaSink}, {@link VoiceRoomGateway}) so tests can inject offline doubles without
 * loading native ONNX or LiveKit FFI libraries.
 *
 * @author kongweiguang
 */
@Configuration(proxyBeanMethods = false)
@EnableConfigurationProperties(VoiceProperties.class)
public class VoiceConfiguration {

    @Bean
    @ConditionalOnMissingBean
    public VoiceTokenSigner voiceTokenSigner() {
        return new VoiceTokenSigner();
    }

    @Bean(destroyMethod = "close")
    @ConditionalOnMissingBean
    public VoiceHealthProbe voiceHealthProbe() {
        return new VoiceHealthProbe();
    }

    @Bean
    @ConditionalOnMissingBean
    public VoiceMediaSink voiceMediaSink() {
        return VoiceMediaSink.directRoom();
    }

    @Bean(destroyMethod = "close")
    @ConditionalOnMissingBean
    public VoiceRoomGateway voiceRoomGateway(
            VoiceProperties properties, VoiceMediaSink mediaSink) {
        return new VoiceRoomGateway.LiveKitVoiceRoomGateway(properties, mediaSink);
    }

    @Bean(destroyMethod = "close")
    @ConditionalOnMissingBean
    public VoiceSessionManager voiceSessionManager(
            VoiceProperties properties,
            VoiceTokenSigner tokenSigner,
            VoiceHealthProbe healthProbe,
            VoiceRoomGateway roomGateway,
            DemoRuntimeManager runtimeManager) {
        return new VoiceSessionManager(
                properties, tokenSigner, healthProbe, roomGateway, runtimeManager);
    }
}
