/**
 * Speech-to-speech voice providers: xAI (Grok Voice), OpenAI (Realtime) and Google (Gemini Live).
 * Deepgram's Voice Agent, which chains speech-to-text, a text model and text-to-speech, is in
 * deepgram.ts.
 *
 * The browser never sees a provider key. For each call the server trades the key for a short-lived
 * credential, and the widget connects straight to the provider with it:
 *
 * - xAI: POST {base}/realtime/client_secrets, then a WebSocket with the `xai-client-secret.` subprotocol.
 * - OpenAI: POST https://api.openai.com/v1/realtime/client_secrets (the session, model and voice ride in
 *   the secret), then WebRTC: the widget posts its SDP offer to /v1/realtime/calls with the secret as a
 *   bearer token and talks over the `oai-events` data channel. OpenAI recommends WebRTC in browsers.
 * - Gemini: POST https://generativelanguage.googleapis.com/v1beta/auth_tokens for a single-use token
 *   that must start its session within a minute, then the BidiGenerateContentConstrained WebSocket with
 *   `access_token`. The widget sends the setup message first. Gemini takes 16 kHz PCM in and sends
 *   24 kHz PCM out.
 *
 * Every provider gets the same `session` object from the server: `instructions` and `tools` in the
 * OpenAI function shape. The widget adds its own tools (end_call, show_on_page) and notes to it, then
 * sends it in the provider's own form. Shapes follow the providers' docs as of December 2026.
 */
import type { HttpResponse } from '../http.ts';

export const REALTIME_PROVIDERS = ['xai', 'openai', 'gemini'] as const;
export type RealtimeProvider = (typeof REALTIME_PROVIDERS)[number];

export const OPENAI_API = 'https://api.openai.com/v1';
export const OPENAI_CALLS_URL = `${OPENAI_API}/realtime/calls`;
export const GEMINI_API = 'https://generativelanguage.googleapis.com/v1beta';
export const GEMINI_OPENAI_BASE = `${GEMINI_API}/openai/`;
export const GEMINI_LIVE_URL = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained';

/** The rate the widget records and plays. Gemini wants 16 kHz in; the widget converts. */
export const REALTIME_SAMPLE_RATE = 24000;
export const GEMINI_INPUT_RATE = 16000;

/** OpenAI's input transcription model for a conversation session with server VAD. */
export const OPENAI_TRANSCRIBE_MODEL = 'gpt-transcribe';

/** Per provider: the default voice model, voice, and key variable when voice doesn't share the chat host. */
export const REALTIME_DEFAULTS: Record<RealtimeProvider, { model: string; voice: string; key_env: string; host: string }> = {
	xai: { model: 'grok-voice-latest', voice: 'eve', key_env: 'XAI_API_KEY', host: 'api.x.ai' },
	openai: { model: 'gpt-realtime-2.1', voice: 'marin', key_env: 'OPENAI_API_KEY', host: 'api.openai.com' },
	gemini: { model: 'gemini-3.8-live', voice: 'Kore', key_env: 'GEMINI_API_KEY', host: 'generativelanguage.googleapis.com' },
};

export function isRealtimeProvider(value: string): value is RealtimeProvider {
	return (REALTIME_PROVIDERS as readonly string[]).includes(value);
}

/** The host of an API base URL, lower-cased, or '' when it isn't one. */
export function hostOf(baseUrl: string): string {
	try {
		return new URL(baseUrl).hostname.toLowerCase();
	} catch {
		return '';
	}
}

/**
 * The environment variable that holds the voice key. A site's own `ai.voice_key_env` wins. Otherwise
 * voice reuses the chat key when chat is on the same provider, and uses the provider's usual variable
 * when it isn't (XAI_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY).
 */
export function voiceKeyEnv(provider: RealtimeProvider, chatBaseUrl: string, chatKeyEnv: string, override: string): string {
	if (override !== '') {
		return override;
	}
	return hostOf(chatBaseUrl) === REALTIME_DEFAULTS[provider].host ? chatKeyEnv : REALTIME_DEFAULTS[provider].key_env;
}

/** A tool in the OpenAI realtime shape, which xAI shares. */
export interface RealtimeTool {
	type: 'function';
	name: string;
	description: string;
	parameters: object;
}

export interface RealtimeArgs {
	provider: RealtimeProvider;
	apiKey: string;
	/** xAI only: the chat base URL, which must be xAI's. */
	baseUrl: string;
	model: string;
	voice: string;
	instructions: string;
	tools: RealtimeTool[];
	maxSeconds: number;
	/** For Gemini's token expiry. Tests pass a fixed clock. */
	now?: Date;
}

export type PostJson = (url: string, headers: Record<string, string>, json: unknown, timeoutMs?: number) => Promise<HttpResponse | null>;

/** What the widget gets back for a call, or null when the provider refused the key. */
export async function realtimeSession(post: PostJson, args: RealtimeArgs): Promise<Record<string, unknown> | null> {
	switch (args.provider) {
		case 'openai':
			return openaiSession(post, args);
		case 'gemini':
			return geminiSession(post, args);
		default:
			return xaiSession(post, args);
	}
}

/** xAI: unchanged from before this file existed, so a site already on Grok Voice sees no difference. */
async function xaiSession(post: PostJson, args: RealtimeArgs): Promise<Record<string, unknown> | null> {
	const base = args.baseUrl.replace(/\/+$/, '');
	const response = await post(`${base}/realtime/client_secrets`, { Authorization: `Bearer ${args.apiKey}` }, { expires_after: { seconds: 120 } }, 15000);
	const token = field(response, (body) => body.value);
	if (token === null) {
		return null;
	}
	const audio = { format: { type: 'audio/pcm', rate: REALTIME_SAMPLE_RATE } };
	return {
		provider: 'xai',
		url: `wss://${new URL(base).host}/v1/realtime?model=${encodeURIComponent(args.model)}`,
		token,
		max_seconds: args.maxSeconds,
		session: {
			voice: args.voice,
			instructions: args.instructions,
			turn_detection: { type: 'server_vad' },
			audio: { input: audio, output: audio },
			tools: args.tools,
		},
	};
}

/**
 * The OpenAI realtime session. It goes into the client secret, so the model and voice are fixed
 * before the browser connects, and the widget sends it again as session.update with its own tools added.
 */
export function openaiSessionConfig(args: Pick<RealtimeArgs, 'model' | 'voice' | 'instructions' | 'tools'>): Record<string, unknown> {
	return {
		type: 'realtime',
		model: args.model,
		instructions: args.instructions,
		audio: {
			input: { transcription: { model: OPENAI_TRANSCRIBE_MODEL }, turn_detection: { type: 'server_vad' } },
			output: { voice: args.voice },
		},
		tools: args.tools,
	};
}

async function openaiSession(post: PostJson, args: RealtimeArgs): Promise<Record<string, unknown> | null> {
	const session = openaiSessionConfig(args);
	const response = await post(`${OPENAI_API}/realtime/client_secrets`, { Authorization: `Bearer ${args.apiKey}` }, {
		expires_after: { anchor: 'created_at', seconds: 120 },
		session,
	}, 15000);
	const token = field(response, (body) => body.value);
	if (token === null) {
		return null;
	}
	// The model and voice are already in the secret, and voice can't change once audio has played.
	const { model: _model, ...update } = session;
	return {
		provider: 'openai',
		url: OPENAI_CALLS_URL,
		token,
		max_seconds: args.maxSeconds,
		session: update,
	};
}

/**
 * Gemini: a token for one session, which has to start within a minute and lasts the call plus a minute.
 * The token isn't locked to a setup: a locked token fixes every setup field, and the widget adds its
 * own tools and notes, so the widget sends the whole setup itself.
 */
async function geminiSession(post: PostJson, args: RealtimeArgs): Promise<Record<string, unknown> | null> {
	const now = args.now ?? new Date();
	const response = await post(`${GEMINI_API}/auth_tokens`, { 'x-goog-api-key': args.apiKey }, {
		uses: 1,
		expireTime: new Date(now.getTime() + (args.maxSeconds + 60) * 1000).toISOString(),
		newSessionExpireTime: new Date(now.getTime() + 60 * 1000).toISOString(),
	}, 15000);
	const token = field(response, (body) => body.name);
	if (token === null) {
		return null;
	}
	return {
		provider: 'gemini',
		url: `${GEMINI_LIVE_URL}?access_token=${encodeURIComponent(token)}`,
		max_seconds: args.maxSeconds,
		input_rate: GEMINI_INPUT_RATE,
		sample_rate: REALTIME_SAMPLE_RATE,
		setup: geminiSetup(args.model, args.voice),
		session: { instructions: args.instructions, tools: args.tools },
	};
}

/**
 * The Live API setup, without the instructions and tools: the widget adds those from `session`, after
 * its own additions, with `geminiTools` (the same code, in widget.js).
 */
export function geminiSetup(model: string, voice: string): Record<string, unknown> {
	return {
		model: model.startsWith('models/') ? model : `models/${model}`,
		generationConfig: {
			responseModalities: ['AUDIO'],
			speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
		},
		inputAudioTranscription: {},
		outputAudioTranscription: {},
	};
}

/**
 * OpenAI-shape tools as Gemini function declarations. Gemini's schema names types in capitals and
 * takes a subset of JSON Schema. BLOCKING keeps the model waiting for the answer, as the other providers do.
 * widget.js has the same function for the tools it adds.
 */
export function geminiTools(tools: RealtimeTool[]): Record<string, unknown>[] {
	if (tools.length === 0) {
		return [];
	}
	return [{
		functionDeclarations: tools.map((t) => ({
			name: t.name,
			description: t.description,
			parameters: geminiSchema(t.parameters),
			behavior: 'BLOCKING',
		})),
	}];
}

const SCHEMA_KEYS = new Set(['type', 'description', 'enum', 'properties', 'required', 'items', 'nullable', 'format']);

export function geminiSchema(schema: unknown): unknown {
	if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) {
		return schema;
	}
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
		if (!SCHEMA_KEYS.has(key)) {
			continue;
		}
		if (key === 'type' && typeof value === 'string') {
			out.type = value.toUpperCase();
		} else if (key === 'properties' && value !== null && typeof value === 'object') {
			out.properties = Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, geminiSchema(v)]));
		} else if (key === 'items') {
			out.items = geminiSchema(value);
		} else {
			out[key] = value;
		}
	}
	// Gemini refuses an OBJECT with no properties.
	if (out.type === 'OBJECT' && (out.properties === undefined || Object.keys(out.properties as object).length === 0)) {
		delete out.properties;
		delete out.required;
		return Object.keys(out).length === 1 ? undefined : out;
	}
	if (Array.isArray(out.required) && out.required.length === 0) {
		delete out.required;
	}
	return out;
}

function field(response: HttpResponse | null, pick: (body: Record<string, unknown>) => unknown): string | null {
	if (response?.status !== 200) {
		return null;
	}
	try {
		const body = JSON.parse(response.body) as Record<string, unknown>;
		const value = body && typeof body === 'object' ? pick(body) : null;
		return typeof value === 'string' && value !== '' ? value : null;
	} catch {
		return null;
	}
}
