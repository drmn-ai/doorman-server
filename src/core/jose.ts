/**
 * JWT parsing and signature verification for the two algorithms the protocol requires:
 * ES256 and PS384. Signature math is done by Node's crypto. Ported from the plugin's Jose.
 */
import { createHash, createPublicKey, verify as cryptoVerify, constants } from 'node:crypto';

export type Json = Record<string, unknown>;

export function b64urlDecode(input: string): Buffer | null {
	if (input === '' || !/^[A-Za-z0-9_-]+$/.test(input)) {
		return null;
	}
	return Buffer.from(input, 'base64url');
}

export function b64urlEncode(input: Buffer | Uint8Array): string {
	return Buffer.from(input).toString('base64url');
}

export function isObject(value: unknown): value is Json {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function jsonObject(bytes: Buffer | null): Json | null {
	if (bytes === null) {
		return null;
	}
	try {
		const value: unknown = JSON.parse(bytes.toString('utf8'));
		return isObject(value) ? value : null;
	} catch {
		return null;
	}
}

export interface ParsedJwt {
	header: Json;
	payload: Json;
	signed: string;
	signature: Buffer;
}

/** Splits a compact JWT without verifying it. */
export function parse(jwt: string): ParsedJwt | null {
	if (jwt.length > 16384) {
		return null;
	}
	const parts = jwt.split('.');
	if (parts.length !== 3) {
		return null;
	}
	const header = jsonObject(b64urlDecode(parts[0]));
	const payload = jsonObject(b64urlDecode(parts[1]));
	const signature = b64urlDecode(parts[2]);
	if (header === null || payload === null || signature === null) {
		return null;
	}
	return { header, payload, signed: `${parts[0]}.${parts[1]}`, signature };
}

export function isP256(jwk: Json): boolean {
	if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || typeof jwk.x !== 'string' || typeof jwk.y !== 'string') {
		return false;
	}
	return b64urlDecode(jwk.x)?.length === 32 && b64urlDecode(jwk.y)?.length === 32;
}

/**
 * Verifies a signature with a public JWK. The algorithm must fit the key:
 * ES256 needs an EC P-256 key, PS384 an RSA key of at least 2048 bits.
 */
export function verify(alg: unknown, jwk: Json, signed: string, signature: Buffer): boolean {
	try {
		if (alg === 'ES256') {
			if (!isP256(jwk) || signature.length !== 64) {
				return false;
			}
			const key = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: jwk.x as string, y: jwk.y as string }, format: 'jwk' });
			return cryptoVerify('sha256', Buffer.from(signed), { key, dsaEncoding: 'ieee-p1363' }, signature);
		}
		if (alg === 'PS384') {
			if (jwk.kty !== 'RSA' || typeof jwk.n !== 'string' || typeof jwk.e !== 'string') {
				return false;
			}
			const key = createPublicKey({ key: { kty: 'RSA', n: jwk.n, e: jwk.e }, format: 'jwk' });
			if ((key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) {
				return false;
			}
			return cryptoVerify('sha384', Buffer.from(signed), { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 48 }, signature);
		}
	} catch {
		return false;
	}
	return false;
}

/** RFC 7638 thumbprint of an EC P-256 key. */
export function thumbprint(jwk: Json): string {
	const canonical = `{"crv":"P-256","kty":"EC","x":"${String(jwk.x)}","y":"${String(jwk.y)}"}`;
	return b64urlEncode(createHash('sha256').update(canonical).digest());
}

/** True if a JWK carries private key members. */
export function hasPrivateMembers(jwk: Json): boolean {
	return ['d', 'p', 'q', 'dp', 'dq', 'qi', 'k'].some((member) => Object.hasOwn(jwk, member));
}

export function sha256(text: string): string {
	return createHash('sha256').update(text).digest('hex');
}

/** Compares two strings in constant time for equal lengths. */
export function hashEquals(a: string, b: string): boolean {
	const x = Buffer.from(a);
	const y = Buffer.from(b);
	if (x.length !== y.length) {
		return false;
	}
	let diff = 0;
	for (let i = 0; i < x.length; i++) {
		diff |= x[i] ^ y[i];
	}
	return diff === 0;
}
