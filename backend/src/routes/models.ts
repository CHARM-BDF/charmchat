import { Router } from 'express';
import type { Request, Response } from 'express';
import { Ollama } from 'ollama';

const router = Router();

router.get('/', async (_req: Request, res: Response) => {
  try {
    // If FIXED_MODEL is set (e.g. "vertex:claude-sonnet-5-5"), only expose that one combo
    const fixedModel = process.env.FIXED_MODEL;
    if (fixedModel) {
      const [provider, ...rest] = fixedModel.split(':');
      const model = rest.join(':');
      if (provider && model) {
        res.json({ [provider]: [model] });
        return;
      }
    }

    const fixedProviders = process.env.FIXED_PROVIDERS
      ?.split(',')
      .map(p => p.trim().toLowerCase())
      .filter(Boolean);

    const models: Record<string, string[]> = {
      anthropic: [
        'claude-fable-5-2',
        'claude-opus-5-5',
        'claude-sonnet-5-5',
        'claude-haiku-5-5',
        'claude-fable-5-1',
        'claude-opus-5',
        'claude-sonnet-5',
        'claude-opus-4-8',
        'claude-sonnet-4-6',
        'claude-haiku-4-5',
      ],
      bedrock: [
        'global.anthropic.claude-fable-5-2',
        'global.anthropic.claude-opus-5-5',
        'global.anthropic.claude-sonnet-5-5',
        'global.anthropic.claude-haiku-5-5',
        'global.anthropic.claude-fable-5-1',
        'global.anthropic.claude-opus-5',
        'global.anthropic.claude-sonnet-5',
        'global.anthropic.claude-opus-4-8',
        'global.anthropic.claude-sonnet-4-6',
        'global.anthropic.claude-haiku-4-5-20251001-v1:0',
      ],
      openai: ['gpt-5.5', 'gpt-5.5-pro', 'gpt-5.4-mini', 'gpt-5.4-nano', 'gpt-4.1'],
      gemini: [
        'gemini-4-carbon',
        'gemini-4-neon',
        'gemini-4-argon',
        'gemini-4-hydrogen',
        'gemini-3.8-flash',
        'gemini-3.5-flash-lite',
        'gemini-2.5-flash',
      ],
      vertex: [
        // Gemini 4 family: Carbon (strongest), Neon (fast reasoning), Argon, Hydrogen (cheapest)
        'gemini-4-carbon',
        'gemini-4-neon',
        'gemini-4-argon',
        'gemini-4-hydrogen',
        'gemini-3.8-flash',
        'gemini-3.5-flash-lite',
        'claude-fable-5-2',
        'claude-opus-5-5',
        'claude-sonnet-5-5',
        'claude-haiku-5-5',
        'claude-fable-5-1',
        'claude-opus-5',
        'claude-sonnet-5',
        'claude-opus-4-8',
        'claude-sonnet-4-6',
        'claude-haiku-4-5',
        'openai/gpt-oss-120b-maas',
        'openai/gpt-oss-20b-maas',
      ],
      ollama: ['llama3.2'],
    };

    // Try to fetch Ollama models dynamically
    try {
      const ollama = new Ollama({ host: process.env.OLLAMA_HOST || 'http://localhost:11434' });
      const response = await ollama.list();
      if (response.models && response.models.length > 0) {
        models.ollama = response.models.map(m => m.name);
      }
    } catch {
      // Ollama not available, use fallback
    }

    if (fixedProviders && fixedProviders.length > 0) {
      for (const key of Object.keys(models)) {
        if (!fixedProviders.includes(key)) {
          delete models[key];
        }
      }
    }

    res.json(models);
  } catch (error) {
    res.status(500).json({ error: String(error) });
  }
});

export default router;
