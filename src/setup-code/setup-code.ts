import { asBufferSource } from "../util/bytes";
import { scrypt } from "./scrypt";
import { SETUP_WORDS } from "./wordlist";

/**
 * Setup codes: everything a new device needs to join the bucket (endpoint,
 * keys, passphrase, config-sync choices), encrypted with a password Twine
 * generates, so it can be pasted on the new device instead of retyped.
 *
 * Format: `twine-setup-v1:<log2 N>.<r>.<p>.<salt>.<iv>.<ciphertext>` (base64url
 * parts). The password never appears in the code. scrypt (N = 2^16, r = 8,
 * p = 1) stretches it into an AES-256-GCM key, and everything before the
 * ciphertext is authenticated as associated data, so no part of the code
 * can be changed without decryption failing. Shared by the plugin (Settings
 * → Twine) and `twine-cli init`.
 */

export const SETUP_CODE_PREFIX = "twine-setup-v1:";
const ANY_VERSION_PREFIX = /^twine-setup-v(\d+):/;

/** Five words from SETUP_WORDS: about 51 bits. */
export const PASSWORD_WORDS = 5;

export const DEFAULT_KDF = { logN: 16, r: 8, p: 1 } as const;
/** Bounds on what a code may ask for, so a hostile code can't demand gigabytes. */
const KDF_LIMITS = { logN: [14, 20], r: [1, 16], p: [1, 4] } as const;

/** The settings a setup code carries. Never the device name, the sync
 * manifest or any cache: those belong to each device. */
export interface SetupPayload {
	endpoint: string;
	region: string;
	bucket: string;
	accessKeyId: string;
	secretAccessKey: string;
	/** One of passphrase or importedRecoveryKey is set. */
	passphrase: string;
	importedRecoveryKey: string;
	syncConfigFolder: boolean;
	configExcludePatterns: string;
	notificationLevel: "all" | "errors" | "none";
}

export class SetupCodeError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SetupCodeError";
	}
}

/** A wrong password and a damaged code look the same to AES-GCM. */
export class WrongSetupPasswordError extends SetupCodeError {
	constructor() {
		super("Wrong password, or the setup code was changed or cut short.");
		this.name = "WrongSetupPasswordError";
	}
}

/** Picks the settings to share, leaving out anything device-specific. */
export function payloadFromSettings(settings: SetupPayload): SetupPayload {
	return {
		endpoint: settings.endpoint,
		region: settings.region,
		bucket: settings.bucket,
		accessKeyId: settings.accessKeyId,
		secretAccessKey: settings.secretAccessKey,
		passphrase: settings.importedRecoveryKey ? "" : settings.passphrase,
		importedRecoveryKey: settings.importedRecoveryKey,
		syncConfigFolder: settings.syncConfigFolder,
		configExcludePatterns: settings.configExcludePatterns,
		notificationLevel: settings.notificationLevel,
	};
}

/** `maple-orbit-quiet-lantern-bison`: uniform picks from SETUP_WORDS. */
export function generateSetupPassword(words = PASSWORD_WORDS): string {
	const picked: string[] = [];
	const n = SETUP_WORDS.length;
	const limit = Math.floor(0x1_0000_0000 / n) * n; // rejection sampling: no modulo bias
	const buf = new Uint32Array(1);
	while (picked.length < words) {
		crypto.getRandomValues(buf);
		if (buf[0] < limit) picked.push(SETUP_WORDS[buf[0] % n]);
	}
	return picked.join("-");
}

/** Lower case, words joined by `-`, whatever separators were typed. */
export function normalizeSetupPassword(password: string): string {
	return password
		.normalize("NFKC")
		.toLowerCase()
		.split(/[^\p{L}\p{N}]+/u)
		.filter(Boolean)
		.join("-");
}

export async function createSetupCode(
	payload: SetupPayload,
	password: string,
	kdf: { logN: number; r: number; p: number } = DEFAULT_KDF
): Promise<string> {
	if (!payload.passphrase && !payload.importedRecoveryKey) throw new SetupCodeError("No passphrase or recovery key to share yet.");
	const normalized = normalizeSetupPassword(password);
	if (normalized.split("-").length < 4) throw new SetupCodeError("A setup password needs at least four words.");

	const salt = randomBytes(16);
	const iv = randomBytes(12);
	const header = `${SETUP_CODE_PREFIX}${kdf.logN}.${kdf.r}.${kdf.p}.${base64url(salt)}.${base64url(iv)}`;
	const key = await deriveKey(normalized, salt, kdf);
	const plaintext = new TextEncoder().encode(JSON.stringify({ v: 1, settings: payload }));
	const ciphertext = new Uint8Array(
		await crypto.subtle.encrypt(
			{ name: "AES-GCM", iv: asBufferSource(iv), additionalData: asBufferSource(new TextEncoder().encode(header)) },
			key,
			asBufferSource(plaintext)
		)
	);
	return `${header}.${base64url(ciphertext)}`;
}

export async function readSetupCode(code: string, password: string): Promise<SetupPayload> {
	const trimmed = code.replace(/\s+/g, "");
	const version = ANY_VERSION_PREFIX.exec(trimmed);
	if (!version) throw new SetupCodeError("That is not a Twine setup code (it should start with twine-setup-v1:).");
	if (!trimmed.startsWith(SETUP_CODE_PREFIX)) {
		throw new SetupCodeError(`This setup code is version ${version[1]}; update Twine on this device to read it.`);
	}

	const parts = trimmed.slice(SETUP_CODE_PREFIX.length).split(".");
	if (parts.length !== 6) throw new WrongSetupPasswordError();
	const [logNText, rText, pText, saltText, ivText, ctText] = parts;
	const kdf = { logN: Number(logNText), r: Number(rText), p: Number(pText) };
	for (const name of ["logN", "r", "p"] as const) {
		const [min, max] = KDF_LIMITS[name];
		if (!Number.isInteger(kdf[name]) || kdf[name] < min || kdf[name] > max) throw new WrongSetupPasswordError();
	}

	let salt: Uint8Array, iv: Uint8Array, ciphertext: Uint8Array;
	try {
		salt = fromBase64url(saltText);
		iv = fromBase64url(ivText);
		ciphertext = fromBase64url(ctText);
	} catch {
		throw new WrongSetupPasswordError();
	}
	if (salt.length !== 16 || iv.length !== 12 || ciphertext.length < 17) throw new WrongSetupPasswordError();

	const header = trimmed.slice(0, trimmed.lastIndexOf("."));
	const key = await deriveKey(normalizeSetupPassword(password), salt, kdf);
	let plaintext: ArrayBuffer;
	try {
		plaintext = await crypto.subtle.decrypt(
			{ name: "AES-GCM", iv: asBufferSource(iv), additionalData: asBufferSource(new TextEncoder().encode(header)) },
			key,
			asBufferSource(ciphertext)
		);
	} catch {
		throw new WrongSetupPasswordError();
	}
	return validatePayload(JSON.parse(new TextDecoder().decode(plaintext)));
}

async function deriveKey(normalizedPassword: string, salt: Uint8Array, kdf: { logN: number; r: number; p: number }): Promise<CryptoKey> {
	const raw = await scrypt(new TextEncoder().encode(normalizedPassword), salt, 2 ** kdf.logN, kdf.r, kdf.p, 32);
	return crypto.subtle.importKey("raw", asBufferSource(raw), "AES-GCM", false, ["encrypt", "decrypt"]);
}

function validatePayload(data: unknown): SetupPayload {
	const settings = (data as { settings?: Record<string, unknown> } | null)?.settings;
	if (!settings || typeof settings !== "object") throw new SetupCodeError("The setup code holds no settings.");
	const str = (key: string): string => (typeof settings[key] === "string" ? (settings[key] as string) : "");
	const level = str("notificationLevel");
	const payload: SetupPayload = {
		endpoint: str("endpoint"),
		region: str("region") || "auto",
		bucket: str("bucket"),
		accessKeyId: str("accessKeyId"),
		secretAccessKey: str("secretAccessKey"),
		passphrase: str("passphrase"),
		importedRecoveryKey: str("importedRecoveryKey"),
		syncConfigFolder: settings.syncConfigFolder === true,
		configExcludePatterns: str("configExcludePatterns"),
		notificationLevel: level === "errors" || level === "none" ? level : "all",
	};
	if (!payload.endpoint || !payload.bucket || !payload.accessKeyId || !payload.secretAccessKey) {
		throw new SetupCodeError("The setup code is missing the bucket settings.");
	}
	if (!payload.passphrase && !payload.importedRecoveryKey) throw new SetupCodeError("The setup code holds no passphrase.");
	return payload;
}

function randomBytes(n: number): Uint8Array {
	const out = new Uint8Array(n);
	crypto.getRandomValues(out);
	return out;
}

function base64url(bytes: Uint8Array): string {
	let binary = "";
	for (const b of bytes) binary += String.fromCharCode(b);
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64url(text: string): Uint8Array {
	if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new Error("bad base64url");
	const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4);
	const binary = atob(padded);
	const out = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
	return out;
}
