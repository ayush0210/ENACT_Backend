// Shared factory for the OpenAI SDK client, pointed at UF's NaviGator
// Toolkit (an OpenAI-compatible proxy) instead of OpenAI directly.
//
// Every call site in this repo (chat completions, streaming, embeddings,
// TTS, and one-off scripts) must go through this factory instead of
// constructing `new OpenAI(...)` itself, so there is exactly one place that
// resolves credentials/base URL and exactly one failure mode when the
// NaviGator key is missing — intentionally NOT a fallback to a personal
// OpenAI key or endpoint.
import { OpenAI } from 'openai';

const DEFAULT_NAVIGATOR_BASE_URL = 'https://api.navigator.ai.ufl.edu/v1';

export function createNavigatorOpenAIClient() {
    const apiKey = process.env.NAVIGATOR_TOOLKIT_API_KEY;
    if (!apiKey) {
        throw new Error(
            'NAVIGATOR_TOOLKIT_API_KEY is not configured. Set it in the server .env to use UF\'s ' +
                'NaviGator Toolkit — there is no fallback to a personal OpenAI key.',
        );
    }
    return new OpenAI({
        apiKey,
        baseURL: process.env.NAVIGATOR_API_BASE_URL || DEFAULT_NAVIGATOR_BASE_URL,
    });
}
