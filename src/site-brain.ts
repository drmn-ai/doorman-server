import { ChatBrain } from './core/brain.ts';
import type { Knowledge } from './core/knowledge.ts';
import type { postJson } from './http.ts';
import type { SiteConfig } from './sites.ts';

/** Live requests and isolated previews use the same model settings and instructions. */
export function siteBrain(config: SiteConfig, knowledge: Knowledge, apiKey: string, post?: typeof postJson) {
	return new ChatBrain(knowledge, {
		base_url: config.ai.base_url,
		api_key: apiKey,
		model: config.ai.model,
		site_name: config.name,
		instructions: config.instructions,
		assistant_name: config.assistant_name,
		max_reply_tokens: config.limits.max_reply_tokens,
		leads: config.leads.enabled,
		orders: config.orders.url !== '',
	}, post);
}
