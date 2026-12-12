import { runXaiText } from './xai-text.js';
import { compatibleChatAdapters } from './compatible-chat-text.js';
import { runAnthropicText } from './anthropic-text.js';
import { runGeminiText } from './gemini-text.js';
import { runOpenAiText } from './openai-text.js';
import type { ModelInference, ModelProviderId } from './model-hub-config.js';
import type { InferenceResult, TextOptions } from './text-transport.js';

interface TextAdapter {
  run: (request: ModelInference, credential: string, options: TextOptions) => Promise<InferenceResult>;
}

/** Finite, compiled registry. No plugin adapter, arbitrary URL or runtime mutation. */
export const textAdapters = Object.freeze({
  openai: Object.freeze({ run: runOpenAiText }),
  anthropic: Object.freeze({ run: runAnthropicText }),
  gemini: Object.freeze({ run: runGeminiText }),
  xai: Object.freeze({ run: runXaiText }),
  ...compatibleChatAdapters,
} satisfies Record<ModelProviderId, TextAdapter>);
