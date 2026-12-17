import { asBufferSource } from "../util/bytes";

/**
 * scrypt (RFC 7914) for setup codes, in plain TypeScript over WebCrypto's
 * PBKDF2, because WebCrypto has no memory-hard KDF and Obsidian mobile has
 * no Node crypto. Checked against the RFC's test vectors and Node's
 * crypto.scrypt in test/setup-code.test.ts.
 *
 * Memory is 128 * r * N bytes (N = 2^16, r = 8: 64 MiB).
 */
export async function scrypt(
	password: Uint8Array,
	salt: Uint8Array,
	N: number,
	r: number,
	p: number,
	dkLen: number
): Promise<Uint8Array> {
	if (!Number.isInteger(N) || N < 2 || (N & (N - 1)) !== 0) throw new Error("scrypt: N must be a power of two above 1");
	if (!Number.isInteger(r) || r < 1 || !Number.isInteger(p) || p < 1) throw new Error("scrypt: bad r or p");

	const blockWords = 32 * r;
	const B = await pbkdf2Sha256(password, salt, p * 128 * r);
	const words = bytesToWords(B);
	const V = new Uint32Array(blockWords * N);
	const X = new Uint32Array(blockWords);
	const Y = new Uint32Array(blockWords);
	const scratch = new Uint32Array(16);

	for (let i = 0; i < p; i++) {
		const offset = i * blockWords;
		X.set(words.subarray(offset, offset + blockWords));
		for (let j = 0; j < N; j++) {
			V.set(X, j * blockWords);
			blockMix(X, Y, r, scratch);
		}
		for (let j = 0; j < N; j++) {
			const k = X[(2 * r - 1) * 16] & (N - 1);
			const base = k * blockWords;
			for (let w = 0; w < blockWords; w++) X[w] ^= V[base + w];
			blockMix(X, Y, r, scratch);
		}
		words.set(X, offset);
	}

	return pbkdf2Sha256(password, wordsToBytes(words), dkLen);
}

async function pbkdf2Sha256(password: Uint8Array, salt: Uint8Array, dkLen: number): Promise<Uint8Array> {
	const key = await crypto.subtle.importKey("raw", asBufferSource(password), "PBKDF2", false, ["deriveBits"]);
	const bits = await crypto.subtle.deriveBits(
		{ name: "PBKDF2", hash: "SHA-256", salt: asBufferSource(salt), iterations: 1 },
		key,
		dkLen * 8
	);
	return new Uint8Array(bits);
}

/** BlockMix with Salsa20/8, in place on B (2r blocks of 16 words); Y is scratch. */
function blockMix(B: Uint32Array, Y: Uint32Array, r: number, x: Uint32Array): void {
	const X = B.slice((2 * r - 1) * 16, 2 * r * 16);
	for (let i = 0; i < 2 * r; i++) {
		for (let w = 0; w < 16; w++) X[w] ^= B[i * 16 + w];
		salsa208(X, x);
		// Even blocks to the first half, odd blocks to the second.
		const dest = (i % 2 === 0 ? i / 2 : r + (i - 1) / 2) * 16;
		Y.set(X, dest);
	}
	B.set(Y);
}

function salsa208(B: Uint32Array, x: Uint32Array): void {
	x.set(B);
	for (let i = 0; i < 8; i += 2) {
		x[4] ^= rotl(x[0] + x[12], 7);
		x[8] ^= rotl(x[4] + x[0], 9);
		x[12] ^= rotl(x[8] + x[4], 13);
		x[0] ^= rotl(x[12] + x[8], 18);
		x[9] ^= rotl(x[5] + x[1], 7);
		x[13] ^= rotl(x[9] + x[5], 9);
		x[1] ^= rotl(x[13] + x[9], 13);
		x[5] ^= rotl(x[1] + x[13], 18);
		x[14] ^= rotl(x[10] + x[6], 7);
		x[2] ^= rotl(x[14] + x[10], 9);
		x[6] ^= rotl(x[2] + x[14], 13);
		x[10] ^= rotl(x[6] + x[2], 18);
		x[3] ^= rotl(x[15] + x[11], 7);
		x[7] ^= rotl(x[3] + x[15], 9);
		x[11] ^= rotl(x[7] + x[3], 13);
		x[15] ^= rotl(x[11] + x[7], 18);
		x[1] ^= rotl(x[0] + x[3], 7);
		x[2] ^= rotl(x[1] + x[0], 9);
		x[3] ^= rotl(x[2] + x[1], 13);
		x[0] ^= rotl(x[3] + x[2], 18);
		x[6] ^= rotl(x[5] + x[4], 7);
		x[7] ^= rotl(x[6] + x[5], 9);
		x[4] ^= rotl(x[7] + x[6], 13);
		x[5] ^= rotl(x[4] + x[7], 18);
		x[11] ^= rotl(x[10] + x[9], 7);
		x[8] ^= rotl(x[11] + x[10], 9);
		x[9] ^= rotl(x[8] + x[11], 13);
		x[10] ^= rotl(x[9] + x[8], 18);
		x[12] ^= rotl(x[15] + x[14], 7);
		x[13] ^= rotl(x[12] + x[15], 9);
		x[14] ^= rotl(x[13] + x[12], 13);
		x[15] ^= rotl(x[14] + x[13], 18);
	}
	for (let i = 0; i < 16; i++) B[i] = (B[i] + x[i]) >>> 0;
}

function rotl(a: number, b: number): number {
	return (a << b) | (a >>> (32 - b));
}

/** Little-endian, whatever the platform's byte order. */
function bytesToWords(bytes: Uint8Array): Uint32Array {
	const out = new Uint32Array(bytes.length / 4);
	for (let i = 0; i < out.length; i++) {
		out[i] = (bytes[i * 4] | (bytes[i * 4 + 1] << 8) | (bytes[i * 4 + 2] << 16) | (bytes[i * 4 + 3] << 24)) >>> 0;
	}
	return out;
}

function wordsToBytes(words: Uint32Array): Uint8Array {
	const out = new Uint8Array(words.length * 4);
	for (let i = 0; i < words.length; i++) {
		const w = words[i];
		out[i * 4] = w & 0xff;
		out[i * 4 + 1] = (w >>> 8) & 0xff;
		out[i * 4 + 2] = (w >>> 16) & 0xff;
		out[i * 4 + 3] = (w >>> 24) & 0xff;
	}
	return out;
}
