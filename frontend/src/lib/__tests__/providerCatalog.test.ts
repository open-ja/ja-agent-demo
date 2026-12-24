import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  API_KEY_SOURCE_LABELS,
  LIVE_APIS,
  PROVIDER_LABELS,
  PROVIDER_PRESETS,
  buildProtocolTransitionPatch,
  connectionPlaceholders,
  defaultEndpoint,
  defaultModelFor,
  defaultProviderFor,
  formatApiKeySource,
  isCompleteEndpointUrl,
  isKnownProviderFor,
  presetMatchesForm,
} from '../providerCatalog.ts';
import type { ConfigApi } from '../../types.ts';

test('catalog presets include all six built-in providers with coherent auth modes', () => {
  const ids = PROVIDER_PRESETS.map((preset) => preset.id);
  assert.deepEqual(ids, ['magpie', 'openai', 'anthropic', 'gemini', 'deepseek', 'ollama']);

  const anthropic = PROVIDER_PRESETS.find((preset) => preset.id === 'anthropic');
  assert.equal(anthropic?.model, 'claude-sonnet-4-5');
  assert.equal(anthropic?.authenticationMode, 'API_KEY');

  const ollama = PROVIDER_PRESETS.find((preset) => preset.id === 'ollama');
  assert.equal(ollama?.provider, 'ollama');
  assert.equal(ollama?.api, 'openai-completions');
  assert.equal(ollama?.model, 'qwen3:8b');
  assert.equal(ollama?.endpoint, 'http://127.0.0.1:11434/v1');
  assert.equal(ollama?.authenticationMode, 'ANONYMOUS');

  assert.equal(defaultModelFor('anthropic', 'anthropic-messages'), 'claude-sonnet-4-5');
  assert.equal(defaultProviderFor('google-gemini'), 'google');
  assert.equal(defaultEndpoint('ollama', 'openai-completions'), 'http://127.0.0.1:11434/v1');
});

test('4x4 protocol transition matrix keeps official base URLs and complete URLs coherent', () => {
  const expectedDefaults: Record<ConfigApi, { provider: string; model: string; endpoint: string }> = {
    'openai-completions': {
      provider: 'openai',
      model: 'gpt-4.1-mini',
      endpoint: 'https://api.openai.com/v1',
    },
    'openai-responses': {
      provider: 'openai',
      model: 'gpt-4.1-mini',
      endpoint: 'https://api.openai.com/v1',
    },
    'anthropic-messages': {
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      endpoint: 'https://api.anthropic.com/v1',
    },
    'google-gemini': {
      provider: 'google',
      model: 'gemini-2.5-flash',
      endpoint: 'https://generativelanguage.googleapis.com/v1beta',
    },
    'demo-sim': { provider: 'demo', model: 'ja-demo-sim', endpoint: '' },
  };

  const completeUrls: Record<(typeof LIVE_APIS)[number], string> = {
    'openai-completions': 'https://api.openai.com/v1/chat/completions',
    'openai-responses': 'https://api.openai.com/v1/responses',
    'anthropic-messages': 'https://api.anthropic.com/v1/messages',
    'google-gemini':
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse',
  };

  for (const fromApi of LIVE_APIS) {
    for (const toApi of LIVE_APIS) {
      const fromDefaults = expectedDefaults[fromApi];
      const toDefaults = expectedDefaults[toApi];

      // Base URL form
      const basePatch = buildProtocolTransitionPatch(
        {
          api: fromApi,
          provider: fromDefaults.provider,
          model: fromDefaults.model,
          endpoint: fromDefaults.endpoint,
        },
        toApi,
      );
      if (fromApi === toApi) {
        assert.deepEqual(basePatch, {});
      } else {
        assert.deepEqual(basePatch, { api: toApi, ...toDefaults });
      }

      // Complete URL form must NEVER leak terminal suffix onto another protocol
      const completePatch = buildProtocolTransitionPatch(
        {
          api: fromApi,
          provider: fromDefaults.provider,
          model: fromDefaults.model,
          endpoint: completeUrls[fromApi],
        },
        toApi,
      );
      if (fromApi === toApi) {
        assert.deepEqual(completePatch, {});
      } else {
        assert.deepEqual(completePatch, { api: toApi, ...toDefaults });
        assert.equal(isCompleteEndpointUrl(completePatch.endpoint ?? ''), false);
      }
    }
  }
});

test('DeepSeek transitions preserve provider and model between openai-completions and anthropic-messages', () => {
  const toAnthropic = buildProtocolTransitionPatch(
    {
      api: 'openai-completions',
      provider: 'deepseek',
      model: 'deepseek-chat',
      endpoint: 'https://api.deepseek.com/v1',
    },
    'anthropic-messages',
  );
  assert.deepEqual(toAnthropic, {
    api: 'anthropic-messages',
    provider: 'deepseek',
    model: 'deepseek-chat',
    endpoint: 'https://api.deepseek.com/anthropic',
  });

  const backToOpenAi = buildProtocolTransitionPatch(
    {
      api: 'anthropic-messages',
      provider: 'deepseek',
      model: 'deepseek-chat',
      endpoint: 'https://api.deepseek.com/anthropic',
    },
    'openai-completions',
  );
  assert.deepEqual(backToOpenAi, {
    api: 'openai-completions',
    provider: 'deepseek',
    model: 'deepseek-chat',
    endpoint: 'https://api.deepseek.com/v1',
  });

  // Complete DeepSeek URL also normalizes cleanly
  const fromComplete = buildProtocolTransitionPatch(
    {
      api: 'openai-completions',
      provider: 'deepseek',
      model: 'deepseek-chat',
      endpoint: 'https://api.deepseek.com/v1/chat/completions',
    },
    'anthropic-messages',
  );
  assert.deepEqual(fromComplete, {
    api: 'anthropic-messages',
    provider: 'deepseek',
    model: 'deepseek-chat',
    endpoint: 'https://api.deepseek.com/anthropic',
  });

  // Switching DeepSeek to Gemini adopts coherent Gemini defaults
  const toGemini = buildProtocolTransitionPatch(
    {
      api: 'openai-completions',
      provider: 'deepseek',
      model: 'deepseek-chat',
      endpoint: 'https://api.deepseek.com/v1',
    },
    'google-gemini',
  );
  assert.deepEqual(toGemini, {
    api: 'google-gemini',
    provider: 'google',
    model: 'gemini-2.5-flash',
    endpoint: 'https://generativelanguage.googleapis.com/v1beta',
  });

  // P1-3: DeepSeek preserves explicit non-default model (deepseek-reasoner); blank fills default.
  const reasonerToAnthropic = buildProtocolTransitionPatch(
    {
      api: 'openai-completions',
      provider: 'deepseek',
      model: 'deepseek-reasoner',
      endpoint: 'https://api.deepseek.com/v1',
    },
    'anthropic-messages',
  );
  assert.deepEqual(reasonerToAnthropic, {
    api: 'anthropic-messages',
    provider: 'deepseek',
    model: 'deepseek-reasoner',
    endpoint: 'https://api.deepseek.com/anthropic',
  });

  const reasonerBackToOpenAi = buildProtocolTransitionPatch(
    {
      api: 'anthropic-messages',
      provider: 'deepseek',
      model: 'deepseek-reasoner',
      endpoint: 'https://api.deepseek.com/anthropic',
    },
    'openai-completions',
  );
  assert.deepEqual(reasonerBackToOpenAi, {
    api: 'openai-completions',
    provider: 'deepseek',
    model: 'deepseek-reasoner',
    endpoint: 'https://api.deepseek.com/v1',
  });

  const blankModelToAnthropic = buildProtocolTransitionPatch(
    {
      api: 'openai-completions',
      provider: 'deepseek',
      model: '',
      endpoint: 'https://api.deepseek.com/v1',
    },
    'anthropic-messages',
  );
  assert.deepEqual(blankModelToAnthropic, {
    api: 'anthropic-messages',
    provider: 'deepseek',
    model: 'deepseek-chat',
    endpoint: 'https://api.deepseek.com/anthropic',
  });
});

test('P1-3: built-in provider paired with custom gateway preserves origin and path prefix', () => {
  const customToResponses = buildProtocolTransitionPatch(
    {
      api: 'openai-completions',
      provider: 'openai',
      model: 'gpt-4.1',
      endpoint: 'https://gateway.example.org/v1/chat/completions',
    },
    'openai-responses',
  );
  assert.deepEqual(customToResponses, {
    api: 'openai-responses',
    provider: 'openai',
    model: 'gpt-4.1',
    endpoint: 'https://gateway.example.org/v1/responses',
  });

  const customToAnthropic = buildProtocolTransitionPatch(
    {
      api: 'openai-completions',
      provider: 'openai',
      model: 'my-gateway-model',
      endpoint: 'https://gateway.example.org/v1/chat/completions',
    },
    'anthropic-messages',
  );
  assert.deepEqual(customToAnthropic, {
    api: 'anthropic-messages',
    provider: 'openai',
    model: 'my-gateway-model',
    endpoint: 'https://gateway.example.org/v1/messages',
  });

  const customBaseToGemini = buildProtocolTransitionPatch(
    {
      api: 'openai-completions',
      provider: 'openai',
      model: 'my-gateway-model',
      endpoint: 'https://gateway.example.org/proxy/v1',
    },
    'google-gemini',
  );
  assert.deepEqual(customBaseToGemini, {
    api: 'google-gemini',
    provider: 'openai',
    model: 'my-gateway-model',
    endpoint: 'https://gateway.example.org/proxy/v1',
  });

  const customCompleteToGemini = buildProtocolTransitionPatch(
    {
      api: 'openai-completions',
      provider: 'openai',
      model: 'my-gateway-model',
      endpoint: 'https://gateway.example.org/proxy/v1/chat/completions',
    },
    'google-gemini',
  );
  assert.deepEqual(customCompleteToGemini, {
    api: 'google-gemini',
    provider: 'openai',
    model: 'my-gateway-model',
    endpoint: 'https://gateway.example.org/proxy/v1',
  });

  // Official host with custom proxy path is also preserved instead of replaced.
  const officialHostCustomPath = buildProtocolTransitionPatch(
    {
      api: 'openai-completions',
      provider: 'openai',
      model: 'gpt-4.1',
      endpoint: 'https://api.openai.com/custom-proxy/v1/chat/completions',
    },
    'anthropic-messages',
  );
  assert.deepEqual(officialHostCustomPath, {
    api: 'anthropic-messages',
    provider: 'openai',
    model: 'gpt-4.1',
    endpoint: 'https://api.openai.com/custom-proxy/v1/messages',
  });

  // DeepSeek paired with custom gateway preserves origin/prefix and explicit model.
  const deepSeekCustomGateway = buildProtocolTransitionPatch(
    {
      api: 'openai-completions',
      provider: 'deepseek',
      model: 'deepseek-reasoner',
      endpoint: 'https://gateway.example.org/ds/v1/chat/completions',
    },
    'anthropic-messages',
  );
  assert.deepEqual(deepSeekCustomGateway, {
    api: 'anthropic-messages',
    provider: 'deepseek',
    model: 'deepseek-reasoner',
    endpoint: 'https://gateway.example.org/ds/v1/messages',
  });
});

test('custom provider preserves provider, model, and endpoint including blank endpoint across all 4x4 transitions', () => {
  for (const fromApi of LIVE_APIS) {
    for (const toApi of LIVE_APIS) {
      if (fromApi === toApi) continue;

      const blankPatch = buildProtocolTransitionPatch(
        {
          api: fromApi,
          provider: 'acme-gateway',
          model: 'acme-llm-2',
          endpoint: '',
        },
        toApi,
      );
      assert.deepEqual(blankPatch, {
        api: toApi,
        provider: 'acme-gateway',
        model: 'acme-llm-2',
        endpoint: '',
      });

      const customUrlPatch = buildProtocolTransitionPatch(
        {
          api: fromApi,
          provider: 'acme-gateway',
          model: 'acme-llm-2',
          endpoint: 'https://llm.acme.internal/proxy/v1',
        },
        toApi,
      );
      assert.deepEqual(customUrlPatch, {
        api: toApi,
        provider: 'acme-gateway',
        model: 'acme-llm-2',
        endpoint: 'https://llm.acme.internal/proxy/v1',
      });
    }
  }
});

test('Ollama and Magpie presets transition coherently to other protocols', () => {
  const ollamaToAnthropic = buildProtocolTransitionPatch(
    {
      api: 'openai-completions',
      provider: 'ollama',
      model: 'qwen3:8b',
      endpoint: 'http://127.0.0.1:11434/v1',
    },
    'anthropic-messages',
  );
  assert.deepEqual(ollamaToAnthropic, {
    api: 'anthropic-messages',
    provider: 'anthropic',
    model: 'claude-sonnet-4-5',
    endpoint: 'https://api.anthropic.com/v1',
  });

  const magpieToResponses = buildProtocolTransitionPatch(
    {
      api: 'openai-completions',
      provider: 'magpie',
      model: 'auto/deepseek-v4.1-flash',
      endpoint: '',
    },
    'openai-responses',
  );
  assert.deepEqual(magpieToResponses, {
    api: 'openai-responses',
    provider: 'openai',
    model: 'gpt-4.1-mini',
    endpoint: 'https://api.openai.com/v1',
  });

  assert.equal(isKnownProviderFor('ollama', 'openai-completions'), true);
  assert.equal(isKnownProviderFor('custom-corp', 'openai-completions'), false);
});

test('OpenAI switching between completions and responses keeps custom model while normalizing complete URL', () => {
  const patch = buildProtocolTransitionPatch(
    {
      api: 'openai-completions',
      provider: 'openai',
      model: 'gpt-4.1',
      endpoint: 'https://api.openai.com/v1/chat/completions',
    },
    'openai-responses',
  );
  assert.deepEqual(patch, {
    api: 'openai-responses',
    provider: 'openai',
    model: 'gpt-4.1',
    endpoint: 'https://api.openai.com/v1',
  });
});

test('localized labels and preset matching work consistently', () => {
  assert.equal(API_KEY_SOURCE_LABELS.manual, '手动配置');
  assert.equal(API_KEY_SOURCE_LABELS.env, '环境变量');
  assert.equal(API_KEY_SOURCE_LABELS['local-pi'], '本机 Pi 配置');
  assert.equal(API_KEY_SOURCE_LABELS.none, '未配置');

  assert.equal(formatApiKeySource('manual', true), '手动配置');
  assert.equal(formatApiKeySource('env', true), '环境变量');
  assert.equal(formatApiKeySource('local-pi', true), '本机 Pi 配置');
  assert.equal(formatApiKeySource('none', false), '未配置');
  assert.equal(formatApiKeySource('custom-vault', true), '服务端已配置');
  assert.equal(formatApiKeySource('', false), '未配置');
  assert.equal(PROVIDER_LABELS.ollama, 'Local Ollama');

  const ollamaPreset = PROVIDER_PRESETS.find((preset) => preset.id === 'ollama')!;
  assert.equal(
    presetMatchesForm(ollamaPreset, {
      mode: 'live',
      provider: 'Ollama',
      api: 'openai-completions',
      model: 'qwen3:8b',
      endpoint: 'http://127.0.0.1:11434/v1/',
      authenticationMode: 'ANONYMOUS',
    }),
    true,
  );
  assert.equal(
    presetMatchesForm(ollamaPreset, {
      mode: 'live',
      provider: 'Ollama',
      api: 'openai-completions',
      model: 'qwen3:8b',
      endpoint: 'http://127.0.0.1:11434/v1/',
      authenticationMode: 'API_KEY',
    }),
    false,
  );
  assert.equal(
    presetMatchesForm(ollamaPreset, {
      mode: 'demo',
      provider: 'ollama',
      api: 'openai-completions',
      model: 'qwen3:8b',
      endpoint: 'http://127.0.0.1:11434/v1',
      authenticationMode: 'ANONYMOUS',
    }),
    false,
  );

  const ollamaPlaceholders = connectionPlaceholders('ollama', 'openai-completions');
  assert.equal(ollamaPlaceholders.model, 'qwen3:8b');
  assert.ok(ollamaPlaceholders.note);
});

test('P2-1: custom gateway round-trip adapts terminal suffix back to OpenAI completions', () => {
  const toAnthropic = buildProtocolTransitionPatch(
    {
      api: 'openai-completions',
      provider: 'openai',
      model: 'my-gateway-model',
      endpoint: 'https://gateway.example.org/v1/chat/completions',
    },
    'anthropic-messages',
  );
  assert.deepEqual(toAnthropic, {
    api: 'anthropic-messages',
    provider: 'openai',
    model: 'my-gateway-model',
    endpoint: 'https://gateway.example.org/v1/messages',
  });

  const backToOpenAi = buildProtocolTransitionPatch(
    {
      api: 'anthropic-messages',
      provider: toAnthropic.provider ?? 'openai',
      model: toAnthropic.model ?? 'my-gateway-model',
      endpoint: toAnthropic.endpoint ?? '',
    },
    'openai-completions',
  );
  assert.deepEqual(backToOpenAi, {
    api: 'openai-completions',
    provider: 'openai',
    model: 'my-gateway-model',
    endpoint: 'https://gateway.example.org/v1/chat/completions',
  });

  // Custom provider with plain base URL or blank endpoint still stays verbatim.
  const customBase = buildProtocolTransitionPatch(
    {
      api: 'openai-completions',
      provider: 'my-proxy',
      model: 'm1',
      endpoint: 'https://custom.local/v1',
    },
    'anthropic-messages',
  );
  assert.equal(customBase.endpoint, 'https://custom.local/v1');

  const customBlank = buildProtocolTransitionPatch(
    {
      api: 'openai-completions',
      provider: 'my-proxy',
      model: 'm1',
      endpoint: '',
    },
    'anthropic-messages',
  );
  assert.equal(customBlank.endpoint, '');
});
