/**
 * Phase 3.1: services/geminiService.ts — AI Analysis Tests
 *
 * Success criteria:
 * - Non-blocking failures: UI remains functional if AI fails
 * - Timeout handling: User can proceed without AI (timeout returns null)
 * - Schema validation: Response matches FieldDefinition[] structure
 *
 * IMPORTANT: Per product requirements, analyzeImage returns null on any failure
 * to ensure graceful degradation and non-blocking UX.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FieldDefinition } from '@/types';

// Mock supabase module to prevent issues with auth.getSession() and fake timers
vi.mock('@/services/supabase', () => ({
  supabase: null,
  isSupabaseConfigured: () => false,
  ensureAuth: async () => null,
  signUpWithEmail: async () => null,
  signInWithEmail: async () => null,
  signOutUser: async () => {},
}));

async function importGeminiServiceFresh(env: { aiEnabled?: string; apiBaseUrl?: string } = {}) {
  vi.resetModules();
  if (env.aiEnabled !== undefined) vi.stubEnv('VITE_AI_ENABLED', env.aiEnabled);
  if (env.apiBaseUrl !== undefined) vi.stubEnv('VITE_API_BASE_URL', env.apiBaseUrl);
  return await import('@/services/geminiService');
}

function createOkJsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('services/geminiService.ts - analyzeImage (Phase 3.1)', () => {
  const fields: FieldDefinition[] = [
    { id: 'artist', label: 'Artist', type: 'text' } as FieldDefinition,
  ];

  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv('VITE_API_BASE_URL', 'http://localhost:8787');
    vi.stubEnv('VITE_AI_ENABLED', 'true');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('happy path: posts image + field schema to /ai/analyze-item and returns {title, aiDescription, notes (alias), data}', async () => {
    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/ai/analyze-item')) {
        expect(init?.method).toBe('POST');
        const body = JSON.parse(String(init?.body ?? 'null'));
        expect(body).toMatchObject({ imageBase64: 'BASE64', fields });
        return createOkJsonResponse({
          title: 'Analyzed Item',
          aiDescription: 'A vinyl record with a blue cover.',
          notes: 'A vinyl record with a blue cover.',
          data: { artist: 'Miles Davis' },
        });
      }
      // Health check
      return createOkJsonResponse({ geminiConfigured: true });
    });
    vi.stubGlobal('fetch', fetchSpy);

    const mod = await importGeminiServiceFresh();
    const result = await mod.analyzeImage('BASE64', fields);

    expect(result).toEqual({
      status: 'success',
      title: 'Analyzed Item',
      aiDescription: 'A vinyl record with a blue cover.',
      notes: 'A vinyl record with a blue cover.',
      data: { artist: 'Miles Davis' },
    });
  });

  it('falls back to legacy `notes` field when server omits aiDescription', async () => {
    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/ai/analyze-item')) {
        return createOkJsonResponse({
          title: 'Legacy server',
          notes: 'Only the old field.',
          data: {},
        });
      }
      return createOkJsonResponse({ geminiConfigured: true });
    });
    vi.stubGlobal('fetch', fetchSpy);

    const mod = await importGeminiServiceFresh();
    const result = await mod.analyzeImage('BASE64', fields);

    expect(result).toMatchObject({
      status: 'success',
      aiDescription: 'Only the old field.',
      notes: 'Only the old field.',
    });
  });

  it('graceful degradation: returns {status:"disabled"} when AI is disabled', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(createOkJsonResponse({ geminiConfigured: false })),
    );
    const mod = await importGeminiServiceFresh({ aiEnabled: 'false' });

    const result = await mod.analyzeImage('BASE64', fields);
    expect(result).toEqual({ status: 'disabled' });
  });

  it('graceful degradation: returns {status:"error"} on network failure', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string) => {
        if (url.includes('/health')) {
          return createOkJsonResponse({ geminiConfigured: true });
        }
        throw new Error('Network down');
      }),
    );

    const mod = await importGeminiServiceFresh();
    const result = await mod.analyzeImage('BASE64', fields);

    // Network failures are transient, so they are flagged retryable.
    expect(result).toEqual({ status: 'error', message: 'Network down', retryable: true });
    expect(warnSpy).toHaveBeenCalledWith('AI analysis failed:', expect.any(Error));

    warnSpy.mockRestore();
  });

  it('flags 5xx/overload failures as retryable and hard 4xx failures as not', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const makeMod = async (status: number) => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockImplementation(async (url: string) => {
          if (url.includes('/health')) {
            return createOkJsonResponse({ geminiConfigured: true });
          }
          return new Response(JSON.stringify({ error: 'boom' }), { status });
        }),
      );
      const mod = await importGeminiServiceFresh();
      return mod.analyzeImage('BASE64', fields);
    };

    // Server overloaded / rate limited / request timeout → worth a retry.
    expect(await makeMod(503)).toMatchObject({ status: 'error', retryable: true });
    expect(await makeMod(429)).toMatchObject({ status: 'error', retryable: true });
    expect(await makeMod(408)).toMatchObject({ status: 'error', retryable: true });
    // Bad / blocked / oversized request → a plain retry won't help.
    expect(await makeMod(422)).toMatchObject({ status: 'error', retryable: false });
    expect(await makeMod(413)).toMatchObject({ status: 'error', retryable: false });
    // Any other 4xx is hard by default (not just the enumerated ones).
    expect(await makeMod(451)).toMatchObject({ status: 'error', retryable: false });
    expect(await makeMod(418)).toMatchObject({ status: 'error', retryable: false });

    warnSpy.mockRestore();
  });

  it('graceful degradation: returns {status:"error"} on non-OK response (401, 429, etc)', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string) => {
        if (url.includes('/health')) {
          return createOkJsonResponse({ geminiConfigured: true });
        }
        return new Response(JSON.stringify({ error: 'Invalid API key' }), { status: 401 });
      }),
    );

    const mod = await importGeminiServiceFresh();
    const result = await mod.analyzeImage('BASE64', fields);

    expect(result.status).toBe('error');
    warnSpy.mockRestore();
  });

  it('graceful degradation: returns {status:"error"} after 30s timeout', async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const fetchSpy = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes('/health')) {
        return createOkJsonResponse({ geminiConfigured: true });
      }
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal as AbortSignal | undefined;
        if (signal) {
          signal.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        }
      });
    });
    vi.stubGlobal('fetch', fetchSpy);

    const mod = await importGeminiServiceFresh();

    const promise = mod.analyzeImage('BASE64', fields);

    let result: unknown;
    promise.then((r) => {
      result = r;
    });

    await vi.advanceTimersByTimeAsync(30_000);
    await vi.runAllTimersAsync();

    expect((result as any).status).toBe('error');
    warnSpy.mockRestore();
  });

  it('graceful degradation: returns {status:"error"} on malformed JSON response', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string) => {
        if (url.includes('/health')) {
          return createOkJsonResponse({ geminiConfigured: true });
        }
        return new Response('not valid json', { status: 200 });
      }),
    );

    const mod = await importGeminiServiceFresh();
    const result = await mod.analyzeImage('BASE64', fields);

    expect(result.status).toBe('error');
    warnSpy.mockRestore();
  });
});

describe('services/geminiService.ts - fetchStoryPrompts (CUR-13)', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv('VITE_API_BASE_URL', 'http://localhost:8787');
    vi.stubEnv('VITE_AI_ENABLED', 'true');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('returns server prompts when the proxy responds happily', async () => {
    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/ai/story-prompts')) {
        const body = JSON.parse(String(init?.body ?? 'null'));
        expect(body).toMatchObject({ title: 'Kind of Blue', locale: 'en' });
        return createOkJsonResponse({
          prompts: ['Where did you first hear it?', 'What does it remind you of?', 'Why this one?'],
        });
      }
      return createOkJsonResponse({ geminiConfigured: true });
    });
    vi.stubGlobal('fetch', fetchSpy);

    const mod = await importGeminiServiceFresh();
    const result = await mod.fetchStoryPrompts({ title: 'Kind of Blue', locale: 'en' });
    expect(result.prompts).toHaveLength(3);
  });

  it('returns an empty array (never throws) on network failure', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string) => {
        if (url.includes('/health')) {
          return createOkJsonResponse({ geminiConfigured: true });
        }
        throw new Error('Network down');
      }),
    );

    const mod = await importGeminiServiceFresh();
    const result = await mod.fetchStoryPrompts({ title: 'X' });
    expect(result).toEqual({ prompts: [] });
    warnSpy.mockRestore();
  });

  it('returns an empty array when AI is disabled', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(createOkJsonResponse({ geminiConfigured: false })),
    );
    const mod = await importGeminiServiceFresh({ aiEnabled: 'false' });

    const result = await mod.fetchStoryPrompts({ title: 'X' });
    expect(result).toEqual({ prompts: [] });
  });

  it('filters non-strings and empties out of the proxy response', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string) => {
        if (url.includes('/health')) {
          return createOkJsonResponse({ geminiConfigured: true });
        }
        return createOkJsonResponse({ prompts: ['Real prompt', '', null, 42, 'Another'] });
      }),
    );
    const mod = await importGeminiServiceFresh();
    const result = await mod.fetchStoryPrompts({ title: 'X' });
    expect(result.prompts).toEqual(['Real prompt', 'Another']);
  });
});

describe('services/geminiService.ts - suggestCollectionFields', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv('VITE_API_BASE_URL', 'http://localhost:8787');
    vi.stubEnv('VITE_AI_ENABLED', 'true');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('posts description + locale to /ai/suggest-fields and returns fields', async () => {
    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/ai/suggest-fields')) {
        expect(init?.method).toBe('POST');
        const body = JSON.parse(String(init?.body ?? 'null'));
        expect(body).toMatchObject({ description: 'Vintage postcards', locale: 'en' });
        return createOkJsonResponse({ fields: ['Era', 'Country'] });
      }
      return createOkJsonResponse({ geminiConfigured: true });
    });
    vi.stubGlobal('fetch', fetchSpy);

    const mod = await importGeminiServiceFresh();
    const result = await mod.suggestCollectionFields('Vintage postcards', 'en');
    expect(result).toEqual(['Era', 'Country']);
  });

  it('returns null when AI is disabled', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(createOkJsonResponse({ geminiConfigured: false })),
    );
    const mod = await importGeminiServiceFresh({ aiEnabled: 'false' });

    const result = await mod.suggestCollectionFields('Vintage postcards', 'en');
    expect(result).toBeNull();
  });
});

describe('services/geminiService.ts - AI availability', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('isAiEnabled returns cached value when VITE_AI_ENABLED is set', async () => {
    // When VITE_AI_ENABLED=true is set, the module caches it at load time
    const mod = await importGeminiServiceFresh({ aiEnabled: 'true' });

    // Should return true immediately without health check
    const result = await mod.refreshAiEnabled();
    expect(result).toBe(true);
    expect(mod.isAiEnabled()).toBe(true);
  });

  it('isAiEnabled returns true when VITE_AI_ENABLED=true without health check', async () => {
    const mod = await importGeminiServiceFresh({ aiEnabled: 'true' });
    expect(mod.isAiEnabled()).toBe(true);
  });
});

describe('services/geminiService.ts - enhanceImage', () => {
  const imageEditingAvailableHealth = {
    geminiConfigured: true,
    metadataAnalysisAvailable: true,
    storyPromptsAvailable: true,
    fieldSuggestionsAvailable: true,
    imageEditingAvailable: true,
  };

  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv('VITE_API_BASE_URL', 'http://localhost:8787');
    vi.stubEnv('VITE_AI_ENABLED', 'true');
    vi.stubEnv('VITE_AI_IMAGE_EDIT_ENABLED', 'true');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('happy path: posts image to /gemini/enhance and returns enhanced image', async () => {
    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/gemini/enhance')) {
        expect(init?.method).toBe('POST');
        const body = JSON.parse(String(init?.body ?? 'null'));
        expect(body).toMatchObject({ imageBase64: 'BASE64_IMAGE', strength: 'subtle' });
        return createOkJsonResponse({
          enhancedImageBase64: 'ENHANCED_BASE64',
          metadata: {
            strength: 'subtle',
            promptVersion: 1,
            timestamp: '2026-01-19T00:00:00.000Z',
          },
        });
      }
      // Health check
      return createOkJsonResponse(imageEditingAvailableHealth);
    });
    vi.stubGlobal('fetch', fetchSpy);

    const mod = await importGeminiServiceFresh();
    const result = await mod.enhanceImage('BASE64_IMAGE', 'subtle');

    expect(result).toEqual({
      enhancedImageBase64: 'ENHANCED_BASE64',
      metadata: {
        strength: 'subtle',
        promptVersion: 1,
        timestamp: '2026-01-19T00:00:00.000Z',
      },
    });
  });

  it('supports beautified strength option', async () => {
    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/gemini/enhance')) {
        const body = JSON.parse(String(init?.body ?? 'null'));
        expect(body.strength).toBe('beautified');
        return createOkJsonResponse({
          enhancedImageBase64: 'BEAUTIFIED_BASE64',
          metadata: {
            strength: 'beautified',
            promptVersion: 1,
            timestamp: '2026-01-19T00:00:00.000Z',
          },
        });
      }
      return createOkJsonResponse(imageEditingAvailableHealth);
    });
    vi.stubGlobal('fetch', fetchSpy);

    const mod = await importGeminiServiceFresh();
    const result = await mod.enhanceImage('BASE64_IMAGE', 'beautified');

    expect(result?.metadata.strength).toBe('beautified');
  });

  it('throws error with detailed message on API failure', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string) => {
        if (url.includes('/health')) {
          return createOkJsonResponse(imageEditingAvailableHealth);
        }
        return new Response(
          JSON.stringify({
            error: 'Image enhancement failed',
            details: 'Model not available. The image generation model may not be enabled.',
          }),
          { status: 503 },
        );
      }),
    );

    const mod = await importGeminiServiceFresh();

    await expect(mod.enhanceImage('BASE64_IMAGE')).rejects.toThrow(
      'Image enhancement failed: Model not available',
    );
  });

  it('throws error on network failure (unlike analyzeImage which returns null)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string) => {
        if (url.includes('/health')) {
          return createOkJsonResponse(imageEditingAvailableHealth);
        }
        throw new Error('Network down');
      }),
    );

    const mod = await importGeminiServiceFresh();

    // enhanceImage throws errors (unlike analyzeImage which returns null)
    // This is intentional so the UI can show specific error messages
    await expect(mod.enhanceImage('BASE64_IMAGE')).rejects.toThrow('Network down');
  });

  it('returns null when AI image editing is explicitly disabled', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // Import with AI_IMAGE_EDIT explicitly disabled
    vi.resetModules();
    vi.stubEnv('VITE_API_BASE_URL', 'http://localhost:8787');
    vi.stubEnv('VITE_AI_ENABLED', 'true');
    vi.stubEnv('VITE_AI_IMAGE_EDIT_ENABLED', 'false');

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(createOkJsonResponse({ geminiConfigured: true })),
    );

    const mod = await import('@/services/geminiService');

    const result = await mod.enhanceImage('BASE64_IMAGE');
    expect(result).toBeNull();
    expect(warnSpy).toHaveBeenCalledWith('AI image editing is disabled');

    warnSpy.mockRestore();
  });

  it('does not send the image payload when server health reports editing unavailable', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    vi.resetModules();
    vi.stubEnv('VITE_API_BASE_URL', 'http://localhost:8787');
    vi.stubEnv('VITE_AI_ENABLED', undefined as unknown as string);
    vi.stubEnv('VITE_AI_IMAGE_EDIT_ENABLED', 'true');

    const fetchSpy = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes('/health')) {
        return createOkJsonResponse({
          metadataAnalysisAvailable: true,
          storyPromptsAvailable: true,
          fieldSuggestionsAvailable: true,
          imageEditingAvailable: false,
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal('fetch', fetchSpy);

    const mod = await import('@/services/geminiService');

    await expect(mod.enhanceImage('BASE64_IMAGE')).resolves.toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0][0]).toBe('http://localhost:8787/api/health');
    expect(warnSpy).toHaveBeenCalledWith('AI image editing is disabled');

    warnSpy.mockRestore();
  });

  it('does not use legacy geminiConfigured fallback to enable image editing', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    vi.resetModules();
    vi.stubEnv('VITE_API_BASE_URL', 'http://localhost:8787');
    vi.stubEnv('VITE_AI_ENABLED', undefined as unknown as string);
    vi.stubEnv('VITE_AI_IMAGE_EDIT_ENABLED', 'true');

    const fetchSpy = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes('/health')) {
        return createOkJsonResponse({ geminiConfigured: true });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal('fetch', fetchSpy);

    const mod = await import('@/services/geminiService');

    await expect(mod.refreshAiImageEditEnabled()).resolves.toBe(false);
    await expect(mod.enhanceImage('BASE64_IMAGE')).resolves.toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith('AI image editing is disabled');

    warnSpy.mockRestore();
  });
});

// CUR-166 review: /api/health advertises each AI feature separately. Gating
// every operation on metadataAnalysisAvailable both hid story prompts whenever
// analysis was down and sent requests to endpoints health had reported as
// unavailable.
describe('services/aiService.ts - per-feature capability gating (CUR-166)', () => {
  const fields: FieldDefinition[] = [
    { id: 'artist', label: 'Artist', type: 'text' } as FieldDefinition,
  ];

  const withHealth = async (capabilities: Record<string, boolean>) => {
    vi.resetModules();
    vi.unstubAllEnvs();
    // tests/setup.ts pins VITE_AI_ENABLED=true, which is a "force on, skip
    // health" master switch. Unset it so the health-driven path under test runs.
    vi.stubEnv('VITE_AI_ENABLED', undefined as unknown as string);
    vi.stubEnv('VITE_API_BASE_URL', 'http://localhost:8787');
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string) => {
        if (url.includes('/health')) return createOkJsonResponse(capabilities);
        if (url.includes('/ai/story-prompts')) {
          return createOkJsonResponse({ prompts: ['Where did you find it?'] });
        }
        if (url.includes('/ai/suggest-fields')) {
          return createOkJsonResponse({ fields: ['Artist'] });
        }
        if (url.includes('/ai/analyze-item')) {
          return createOkJsonResponse({ title: 'Record', data: {}, aiDescription: 'A record' });
        }
        throw new Error(`Unexpected request: ${url}`);
      }),
    );
    return await import('@/services/aiService');
  };

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('serves story prompts when analysis is down but prompts are available', async () => {
    const mod = await withHealth({
      metadataAnalysisAvailable: false,
      storyPromptsAvailable: true,
      fieldSuggestionsAvailable: true,
      imageEditingAvailable: false,
    });

    await expect(mod.fetchStoryPrompts({ title: 'Blue Train' })).resolves.toEqual({
      prompts: ['Where did you find it?'],
    });
    await expect(mod.suggestCollectionFields('vinyl')).resolves.toEqual(['Artist']);
    await expect(mod.analyzeImage('BASE64', fields)).resolves.toEqual({ status: 'disabled' });
  });

  it('resolves every capability from a single health request', async () => {
    const mod = await withHealth({
      metadataAnalysisAvailable: true,
      storyPromptsAvailable: true,
      fieldSuggestionsAvailable: true,
      imageEditingAvailable: true,
    });

    await Promise.all([
      mod.refreshAiEnabled(),
      mod.refreshStoryPromptsEnabled(),
      mod.refreshFieldSuggestionsEnabled(),
      mod.refreshAiImageEditEnabled(),
    ]);

    const healthCalls = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.filter(([url]) =>
      (url as string).includes('/health'),
    );
    expect(healthCalls).toHaveLength(1);
  });

  it('serves sequential capability checks from the one health response', async () => {
    // The realistic order: AddItemModal asks about analysis, and only later
    // does ItemDetailScreen ask about image editing. Sharing just the in-flight
    // promise would not cover this, since it is cleared once it resolves.
    const mod = await withHealth({
      metadataAnalysisAvailable: true,
      storyPromptsAvailable: true,
      fieldSuggestionsAvailable: true,
      imageEditingAvailable: true,
    });

    await mod.refreshAiEnabled();
    await mod.refreshStoryPromptsEnabled();
    await mod.refreshFieldSuggestionsEnabled();
    await mod.refreshAiImageEditEnabled();

    const healthCalls = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.filter(([url]) =>
      (url as string).includes('/health'),
    );
    expect(healthCalls).toHaveLength(1);
  });

  it('does not let a failed health check disable features that never asked', async () => {
    // A transient failure must not seed every cache with false: with nothing
    // left unset, no later feature would retry and the whole AI surface would
    // stay off for the life of the page even once the backend recovered.
    vi.resetModules();
    vi.unstubAllEnvs();
    vi.stubEnv('VITE_AI_ENABLED', undefined as unknown as string);
    vi.stubEnv('VITE_API_BASE_URL', 'http://localhost:8787');

    let healthCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string) => {
        if (url.includes('/health')) {
          healthCalls += 1;
          // First check fails; the backend recovers before the second feature asks.
          if (healthCalls === 1) throw new Error('Network down');
          return createOkJsonResponse({
            metadataAnalysisAvailable: true,
            storyPromptsAvailable: true,
            fieldSuggestionsAvailable: true,
            imageEditingAvailable: true,
          });
        }
        throw new Error(`Unexpected request: ${url}`);
      }),
    );

    const mod = await import('@/services/aiService');

    // The feature that hit the outage is disabled, as before.
    await expect(mod.refreshAiEnabled()).resolves.toBe(false);
    // A different feature asked later still retries and sees the recovery.
    await expect(mod.refreshAiImageEditEnabled()).resolves.toBe(true);
    expect(healthCalls).toBe(2);
  });

  it('does not call an endpoint health reports as unavailable', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const mod = await withHealth({
      metadataAnalysisAvailable: true,
      storyPromptsAvailable: false,
      fieldSuggestionsAvailable: false,
      imageEditingAvailable: false,
    });

    await expect(mod.fetchStoryPrompts({ title: 'Blue Train' })).resolves.toEqual({ prompts: [] });
    await expect(mod.suggestCollectionFields('vinyl')).resolves.toBeNull();

    const requested = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.map(
      ([url]) => url as string,
    );
    expect(requested.some((url) => url.includes('/ai/story-prompts'))).toBe(false);
    expect(requested.some((url) => url.includes('/ai/suggest-fields'))).toBe(false);

    warnSpy.mockRestore();
  });

  it('treats a stale `true` client build flag as a kill-switch, deferring to the server (CUR-183)', async () => {
    // Production ships VITE_AI_IMAGE_EDIT_ENABLED=true in the bundle, but photo
    // enhancement is off server-side (it transmits a private photo to a
    // third-party model). The build flag must only be able to force the feature
    // OFF, never force it on past a server that reports it unavailable — so the
    // Enhance control stays hidden without a client rebuild.
    vi.resetModules();
    vi.unstubAllEnvs();
    vi.stubEnv('VITE_AI_ENABLED', undefined as unknown as string);
    vi.stubEnv('VITE_AI_IMAGE_EDIT_ENABLED', 'true');
    vi.stubEnv('VITE_API_BASE_URL', 'http://localhost:8787');
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string) => {
        if (url.includes('/health')) {
          return createOkJsonResponse({
            metadataAnalysisAvailable: true,
            storyPromptsAvailable: true,
            fieldSuggestionsAvailable: true,
            imageEditingAvailable: false,
          });
        }
        throw new Error(`Unexpected request: ${url}`);
      }),
    );

    const mod = await import('@/services/aiService');

    await expect(mod.refreshAiImageEditEnabled()).resolves.toBe(false);
    expect(mod.isAiImageEditEnabled()).toBe(false);
  });
});
