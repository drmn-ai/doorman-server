/**
 * Counters that keep an open endpoint from running up the site owner's AI bill, as in the plugin:
 * a daily cap on replies and voice calls, and per-visitor caps on the widget.
 */
import { createHmac } from 'node:crypto';
import type { Brain, BrainContext, ChatMessage } from './core/brain.ts';
import type { Cache } from './store.ts';

export class Limits {
	private cache: Cache;
	private site: string;

	constructor(cache: Cache, site: string) {
		this.cache = cache;
		this.site = site;
	}

	/** Counts one more use of `bucket` and says whether it is still within `limit` for this `window` of seconds. */
	async allow(bucket: string, limit: number, window: number): Promise<boolean> {
		if (limit <= 0) {
			return false;
		}
		const slot = Math.floor(Date.now() / 1000 / window);
		return (await this.cache.incr(`lim_${this.site}_${bucket}_${slot}`, window)) <= limit;
	}

	static today(): string {
		return new Date().toISOString().slice(0, 10).replace(/-/g, '');
	}
}

/** A bucket name for a visitor, without storing their IP address. */
export function visitor(ip: string, salt = process.env.VISITOR_SALT ?? ''): string {
	return createHmac('sha256', salt === '' ? 'doorman-ai' : salt).update(ip).digest('hex').slice(0, 24);
}

/** Stops the brain after a daily number of replies. */
export class BudgetedBrain implements Brain {
	private inner: Brain;
	private limits: Limits;
	private daily: number;

	constructor(inner: Brain, limits: Limits, daily: number) {
		this.inner = inner;
		this.limits = limits;
		this.daily = daily;
	}

	async reply(messages: ChatMessage[], context: BrainContext): Promise<string> {
		if (!(await this.limits.allow(`replies_${Limits.today()}`, this.daily, 86400))) {
			return 'The assistant has answered as many questions as it can today. Please try again tomorrow, or use the contact page.';
		}
		return this.inner.reply(messages, context);
	}
}
