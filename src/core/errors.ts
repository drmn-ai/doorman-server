/**
 * A protocol error that maps to an HTTP status and a JSON body with an `error` code.
 * Ported from the plugin's PapError.
 */
export class PapError extends Error {
	readonly error: string;
	readonly status: number;
	readonly extra: Record<string, unknown>;
	readonly headers: Record<string, string>;

	constructor(error: string, status = 400, description = '', extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
		super(description);
		this.error = error;
		this.status = status;
		this.extra = extra;
		this.headers = headers;
	}

	body(): Record<string, unknown> {
		const body: Record<string, unknown> = { error: this.error };
		if (this.message !== '') {
			body.error_description = this.message;
		}
		return { ...body, ...this.extra };
	}

	static invalidSession(why = ''): PapError {
		return new PapError('invalid_session', 400, why);
	}

	static invalidRequest(why = ''): PapError {
		return new PapError('invalid_request', 400, why);
	}

	/** The site failed, not the request, such as a database that refused a write. */
	static serverError(why = ''): PapError {
		return new PapError('server_error', 500, why);
	}

	static notFound(): PapError {
		return new PapError('conversation_not_found', 404);
	}
}
