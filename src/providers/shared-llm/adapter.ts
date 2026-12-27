import { randomUUID } from 'node:crypto';

import { SharedLlmClient } from './client.js';
import type { LLMProvider } from '../../core/contracts/llm-provider.js';
import { AppError } from '../../core/errors.js';
import type { GenerateInput, GenerateResult, ProviderHealth } from '../../core/types.js';
import { projectProviderHealth, providerHealthErrorFailure } from '../health-projection.js';

export class SharedLlmProvider implements LLMProvider {
  public readonly name = 'shared-llm' as const;

  constructor(private readonly client: SharedLlmClient) {}

  public async healthCheck(): Promise<ProviderHealth> {
    try {
      return projectProviderHealth(this.name, await this.client.healthCheck());
    } catch (error) {
      return { name: this.name, ok: false, ...providerHealthErrorFailure(error) };
    }
  }

  public async generate(input: GenerateInput): Promise<GenerateResult> {
    const started = Date.now();

    if (!input.input) {
      throw new AppError('VALIDATION_ERROR', 'input field is required for generate', 400);
    }
    const textInput = input.input;

    const data = await this.client.generate({
      input: textInput,
      model: input.model,
      options: input.options,
    });

    return {
      id: `gen_${randomUUID()}`,
      providerUsed: this.name,
      modelUsed: data.model,
      output: data.output,
      usage: data.usage,
      timingMs: Date.now() - started,
    };
  }
}
