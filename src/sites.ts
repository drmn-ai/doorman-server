/**
 * The sites this service answers for. Each site gets its own host (a subdomain the site's owner
 * points here), its own Sessions and conversations, and its own settings. Replace the example
 * below with the real site. Secrets such as the AI provider's key come from environment
 * variables, never from this file.
 */

export interface SiteConfig {
	/** Short id that keeps this site's data apart: `[a-z0-9-]+`. */
	id: string;
	/** The host this service answers on for the site, and the poppy.json `organization.domain`. */
	domain: string;
	/** The site people visit, whose pages the assistant answers from. */
	website: string;
	/** Pages that may load the widget and call its endpoints. */
	origins: string[];
	name: string;
	/** What the poppy.json document tells Personal Agents this agent can do. */
	description: string;
	logo_uri?: string;
	assistant_name: string;
	/** The site owner's own instructions for the assistant. Empty until the owner writes them. */
	instructions: string;
	chat: boolean;
	voice: boolean;
	agents: boolean;
	color: string;
	ai: {
		base_url: string;
		model: string;
		voice_model: string;
		voice_name: string;
		/** The environment variable that holds this site's AI provider key. */
		api_key_env: string;
	};
	limits: {
		daily_replies: number;
		daily_voice: number;
		voice_minutes: number;
		max_reply_tokens: number;
		/** Requests per minute for each Personal Agent. */
		agent_rate: number;
	};
	text: {
		title: string;
		subtitle: string;
		greeting: string;
		no_person: string;
		unavailable: string;
	};
}

/** Sample site. Replace every host, name, and sentence before deploying. */
const SITE: SiteConfig = {
	id: 'example',
	domain: 'agent.example.com',
	website: 'https://www.example.com/',
	origins: ['https://www.example.com', 'https://example.com'],
	name: 'Example',
	description: 'Questions about Example. It gives information only and cannot book, sign up, or change anything.',
	assistant_name: '',
	instructions: '',
	chat: true,
	voice: true,
	agents: true,
	color: '#1f2937',
	ai: {
		base_url: 'https://api.x.ai/v1',
		model: 'grok-4.7',
		voice_model: 'grok-voice-latest',
		voice_name: 'eve',
		api_key_env: 'XAI_API_KEY',
	},
	limits: {
		daily_replies: 500,
		daily_voice: 40,
		voice_minutes: 5,
		max_reply_tokens: 1500,
		agent_rate: 300,
	},
	text: {
		title: 'Example assistant',
		subtitle: 'AI assistant. Answers may contain mistakes.',
		greeting: 'Hi! Ask me anything about Example.',
		no_person: 'No one is available to join this conversation right now. I can keep helping here, or you can reach the team through the contact details on the website.',
		unavailable: "Sorry, I can't answer right now. Please try again later.",
	},
};

export const SITES: SiteConfig[] = [SITE];

export function siteForHost(sites: SiteConfig[], host: string): SiteConfig | null {
	const h = host.toLowerCase();
	return sites.find((s) => s.domain === h) ?? null;
}
