import { GoogleGenAI } from '@google/genai';

export const GENERATION_MODEL = 'gemini-4-hydrogen';
export const EMBEDDING_MODEL = 'gemini-embedding-2';

let cachedClient: GoogleGenAI | null = null;
let cachedApiKey: string | undefined;

export function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || !apiKey.trim()) {
    const err = new Error(
      'GEMINI_API_KEY is not configured on the server. Please add a valid key in Settings > Secrets to enable RAG embeddings and AI responses.'
    );
    (err as any).status = 503;
    (err as any).code = 'API_KEY_MISSING';
    throw err;
  }

  if (!cachedClient || cachedApiKey !== apiKey) {
    cachedClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
    cachedApiKey = apiKey;
  }

  return cachedClient;
}

export function formatGeminiError(err: any): { status: number; message: string; code?: string } {
  const rawMessage = String(err?.message || err || 'Unexpected Gemini API error');
  const statusCode = Number(err?.status || err?.code || 0);

  if (err?.code === 'API_KEY_MISSING') {
    return { status: 503, message: rawMessage, code: 'API_KEY_MISSING' };
  }

  if (
    statusCode === 403 ||
    rawMessage.includes('PERMISSION_DENIED') ||
    rawMessage.includes('API_KEY_INVALID') ||
    rawMessage.includes('API key not valid')
  ) {
    return {
      status: 403,
      message: 'The configured Gemini API key was rejected or lacks permission. Please verify your key in Settings > Secrets.',
      code: 'API_KEY_INVALID',
    };
  }

  if (statusCode === 429 || rawMessage.includes('RESOURCE_EXHAUSTED')) {
    return {
      status: 429,
      message: 'Gemini API rate limit or quota exceeded. Please wait a moment and try again, or upgrade your API key in Settings > Secrets.',
      code: 'RESOURCE_EXHAUSTED',
    };
  }

  if (statusCode === 404 || rawMessage.includes('NOT_FOUND')) {
    return {
      status: 404,
      message: `Requested Gemini model was not found: ${rawMessage}`,
      code: 'MODEL_NOT_FOUND',
    };
  }

  if (statusCode === 503 || rawMessage.includes('UNAVAILABLE') || rawMessage.includes('high demand')) {
    return {
      status: 503,
      message: 'The AI model is temporarily experiencing high demand. Please retry in a few seconds.',
      code: 'UNAVAILABLE',
    };
  }

  return {
    status: statusCode >= 400 && statusCode < 600 ? statusCode : 502,
    message: rawMessage,
  };
}

export async function withRetry<T>(fn: () => Promise<T>, maxRetries = 2, baseDelayMs = 400): Promise<T> {
  let lastError: any;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err: any) {
      lastError = err;
      const msg = String(err?.message || '');
      const status = Number(err?.status || 0);
      const isRetryable =
        status === 429 ||
        status === 503 ||
        status === 500 ||
        msg.includes('UNAVAILABLE') ||
        msg.includes('DEADLINE_EXCEEDED');

      if (!isRetryable || attempt === maxRetries) {
        throw err;
      }

      const delay = baseDelayMs * Math.pow(2, attempt);
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
  throw lastError;
}
