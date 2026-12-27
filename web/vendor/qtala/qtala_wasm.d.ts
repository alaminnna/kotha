/* tslint:disable */
/* eslint-disable */

export class AcceptedAuthSession {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    take_session(): AuthSession;
    readonly accept_wire: Uint8Array;
}

/**
 * Mutually identity-authenticated forward-secret session (ML-DSA-87 + Ed25519
 * handshake, per-message HKDF ratchet, bounded out-of-order window, fast
 * DH/KEM rekey, and mandatory periodic full re-handshake).
 */
export class AuthSession {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    close(): void;
    fast_rekey_offer(): Uint8Array;
    finish_accept(accept_wire: Uint8Array | number[]): void;
    full_rehandshake_offer(local_id: IdentityHandle): Uint8Array;
    recv(wire: Uint8Array | number[]): Uint8Array;
    recv_fast_rekey_offer(offer: Uint8Array | number[]): Uint8Array;
    recv_fast_rekey_response(offer: Uint8Array | number[], resp: Uint8Array | number[]): void;
    recv_full_rehandshake_offer(local_id: IdentityHandle, offer: Uint8Array | number[]): Uint8Array;
    recv_full_rehandshake_response(resp: Uint8Array | number[]): void;
    send(plaintext: Uint8Array | number[]): Uint8Array;
    set_clock_secs(now_secs: bigint): void;
    readonly epoch: bigint;
    readonly is_closed: boolean;
    readonly is_ready: boolean;
    readonly needs_reauth: boolean;
    readonly transcript_hash: Uint8Array;
}

/**
 * Opaque expanded identity signing handle (ML-DSA-87 + Ed25519).
 * Zeroized on drop.
 */
export class IdentityHandle {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    static from_secret(identity_secret: Uint8Array | number[]): IdentityHandle;
    sign(message: Uint8Array | number[]): Uint8Array;
    readonly public_bytes: Uint8Array;
}

export class IdentityKeypair {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    clear(): void;
    sign(message: Uint8Array | number[]): Uint8Array;
    readonly public: Uint8Array;
    readonly secret: Uint8Array;
}

/**
 * Opaque cached identity verifying handle (ML-DSA-87 + Ed25519).
 */
export class IdentityPublicHandle {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    static from_bytes(identity_public: Uint8Array | number[]): IdentityPublicHandle;
    verify(message: Uint8Array | number[], signature: Uint8Array | number[]): void;
}

export class InitiatedAuthSession {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    take_session(): AuthSession;
    readonly handshake: Uint8Array;
}

export class InitiatedSession {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    take_session(): Session;
    readonly handshake: Uint8Array;
}

export class Keypair {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    take_secret_handle(): SecretKeyHandle;
    readonly public: Uint8Array;
    /**
     * Prefer take_secret_handle(); this copies secret bytes to JS.
     */
    readonly secret: Uint8Array;
}

/**
 * Opt-in precomputed X25519 ephemeral pool for `lite` ONLY (NOT quantum-safe).
 * Pool leak loses forward secrecy for pooled messages. Single-use + zeroized.
 */
export class LiteEphemeralPool {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    static create(recipient: PublicKeyHandle, count: number): LiteEphemeralPool;
    encrypt(message: Uint8Array | number[]): Uint8Array;
    readonly remaining: number;
}

/**
 * Opaque cached public-key handle (`pk_hash` + parsed KEM keys).
 * Eliminates repeated 1 MB SHA-512 hashing and 1 MB McEliece copy on encrypt().
 */
export class PublicKeyHandle {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    encrypt_authenticated(sender: IdentityHandle, message: Uint8Array | number[]): Uint8Array;
    encrypt(message: Uint8Array | number[]): Uint8Array;
    encrypt_padded(message: Uint8Array | number[]): Uint8Array;
    encrypt_with_context(context: Uint8Array | number[], message: Uint8Array | number[]): Uint8Array;
    fingerprint(): Uint8Array;
    static from_bytes(public_key: Uint8Array | number[]): PublicKeyHandle;
    session_initiate(): InitiatedSession;
    session_initiate_with_suite(session_suite: number): InitiatedSession;
    readonly level: string;
}

/**
 * Opaque secret-key handle. Secret bytes never leave WASM memory
 * except via explicit export_secret(). Zeroized on drop/free().
 */
export class SecretKeyHandle {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    auth_session_accept(local_id: IdentityHandle, expected_peer_id_public: Uint8Array | number[], init_wire: Uint8Array | number[], max_messages_before_reauth: bigint, max_age_secs: bigint): AcceptedAuthSession;
    clear(): void;
    decrypt_authenticated(recipient_public: Uint8Array | number[], sender_identity_public: Uint8Array | number[], ciphertext: Uint8Array | number[]): Uint8Array;
    decrypt(ciphertext: Uint8Array | number[]): Uint8Array;
    decrypt_with_context(context: Uint8Array | number[], ciphertext: Uint8Array | number[]): Uint8Array;
    decrypt_with_min_level(ciphertext: Uint8Array | number[], min_level: string): Uint8Array;
    /**
     * DEPRECATED for runtime use: prefer handle methods so secret bytes stay in WASM memory.
     */
    export_secret(): Uint8Array;
    session_accept(handshake: Uint8Array | number[]): Session;
}

/**
 * Forward-secret session (per-message ratchet, in-order only).
 */
export class Session {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    recv(ciphertext: Uint8Array | number[]): Uint8Array;
    recv_rekey_offer(wire: Uint8Array | number[]): Uint8Array;
    recv_rekey_response(wire: Uint8Array | number[]): void;
    rekey_offer(): Uint8Array;
    send(message: Uint8Array | number[]): Uint8Array;
    readonly epoch: bigint;
}

export function auth_session_accept(recipient_secret: Uint8Array | number[], local_id: IdentityHandle, expected_peer_id_public: Uint8Array | number[], init_wire: Uint8Array | number[], max_messages_before_reauth: bigint, max_age_secs: bigint): AcceptedAuthSession;

export function auth_session_initiate(recipient_public: Uint8Array | number[], local_id: IdentityHandle, expected_peer_id_public: Uint8Array | number[], max_messages_before_reauth: bigint, max_age_secs: bigint): InitiatedAuthSession;

/**
 * Overwrite a JS-owned buffer copy with zeros.
 */
export function clear_buffer(buf: Uint8Array): void;

export function decrypt(secret: Uint8Array | number[], ciphertext: Uint8Array | number[]): Uint8Array;

export function decrypt_authenticated(recipient_secret: Uint8Array | number[], recipient_public: Uint8Array | number[], sender_identity_public: Uint8Array | number[], ciphertext: Uint8Array | number[]): Uint8Array;

export function decrypt_with_context(secret: Uint8Array | number[], context: Uint8Array | number[], ciphertext: Uint8Array | number[]): Uint8Array;

export function encrypt(_public: Uint8Array | number[], message: Uint8Array | number[]): Uint8Array;

export function encrypt_authenticated(recipient_public: Uint8Array | number[], sender_identity_secret: Uint8Array | number[], message: Uint8Array | number[]): Uint8Array;

export function encrypt_padded(_public: Uint8Array | number[], message: Uint8Array | number[]): Uint8Array;

export function encrypt_with_context(_public: Uint8Array | number[], context: Uint8Array | number[], message: Uint8Array | number[]): Uint8Array;

export function fingerprint(_public: Uint8Array | number[]): Uint8Array;

export function identity_keypair(): IdentityKeypair;

export function import_secret_handle(secret: Uint8Array | number[]): SecretKeyHandle;

export function keypair(): Keypair;

/**
 * Generate a keypair for a difficulty level: "lite", "compact", "balanced", or "max" (default).
 * "lite" is X25519 only and is NOT quantum-safe.
 */
export function keypair_level(level: string): Keypair;

export function keypair_with_suite(suite: number): Keypair;

export function session_accept(recipient_secret: Uint8Array | number[], handshake: Uint8Array | number[]): Session;

export function session_initiate(recipient_public: Uint8Array | number[]): InitiatedSession;

export function session_initiate_with_suite(recipient_public: Uint8Array | number[], session_suite: number): InitiatedSession;

export function sign(identity_secret: Uint8Array | number[], message: Uint8Array | number[]): Uint8Array;

export function unwrap_secret(wrapped: Uint8Array | number[], passphrase: Uint8Array | number[]): Uint8Array;

export function upgrade_secret_blob(secret: Uint8Array | number[]): Uint8Array;

export function verify(identity_public: Uint8Array | number[], message: Uint8Array | number[], signature: Uint8Array | number[]): void;

export function wrap_secret(secret: Uint8Array | number[], passphrase: Uint8Array | number[]): Uint8Array;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_acceptedauthsession_free: (a: number, b: number) => void;
    readonly __wbg_authsession_free: (a: number, b: number) => void;
    readonly __wbg_identityhandle_free: (a: number, b: number) => void;
    readonly __wbg_identitykeypair_free: (a: number, b: number) => void;
    readonly __wbg_identitypublichandle_free: (a: number, b: number) => void;
    readonly __wbg_initiatedauthsession_free: (a: number, b: number) => void;
    readonly __wbg_initiatedsession_free: (a: number, b: number) => void;
    readonly __wbg_keypair_free: (a: number, b: number) => void;
    readonly __wbg_liteephemeralpool_free: (a: number, b: number) => void;
    readonly __wbg_publickeyhandle_free: (a: number, b: number) => void;
    readonly __wbg_secretkeyhandle_free: (a: number, b: number) => void;
    readonly __wbg_session_free: (a: number, b: number) => void;
    readonly acceptedauthsession_accept_wire: (a: number) => [number, number];
    readonly acceptedauthsession_take_session: (a: number) => [number, number, number];
    readonly auth_session_accept: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: bigint, i: bigint) => [number, number, number];
    readonly auth_session_initiate: (a: number, b: number, c: number, d: number, e: number, f: bigint, g: bigint) => [number, number, number];
    readonly authsession_close: (a: number) => void;
    readonly authsession_epoch: (a: number) => bigint;
    readonly authsession_fast_rekey_offer: (a: number) => [number, number, number, number];
    readonly authsession_finish_accept: (a: number, b: number, c: number) => [number, number];
    readonly authsession_full_rehandshake_offer: (a: number, b: number) => [number, number, number, number];
    readonly authsession_is_closed: (a: number) => number;
    readonly authsession_is_ready: (a: number) => number;
    readonly authsession_needs_reauth: (a: number) => number;
    readonly authsession_recv: (a: number, b: number, c: number) => [number, number, number, number];
    readonly authsession_recv_fast_rekey_offer: (a: number, b: number, c: number) => [number, number, number, number];
    readonly authsession_recv_fast_rekey_response: (a: number, b: number, c: number, d: number, e: number) => [number, number];
    readonly authsession_recv_full_rehandshake_offer: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly authsession_recv_full_rehandshake_response: (a: number, b: number, c: number) => [number, number];
    readonly authsession_send: (a: number, b: number, c: number) => [number, number, number, number];
    readonly authsession_set_clock_secs: (a: number, b: bigint) => void;
    readonly authsession_transcript_hash: (a: number) => [number, number];
    readonly clear_buffer: (a: number, b: number, c: any) => void;
    readonly decrypt: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly decrypt_authenticated: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => [number, number, number, number];
    readonly decrypt_with_context: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number, number];
    readonly encrypt: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly encrypt_authenticated: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number, number];
    readonly encrypt_padded: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly encrypt_with_context: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number, number];
    readonly fingerprint: (a: number, b: number) => [number, number];
    readonly identity_keypair: () => [number, number, number];
    readonly identityhandle_from_secret: (a: number, b: number) => [number, number, number];
    readonly identityhandle_public_bytes: (a: number) => [number, number];
    readonly identityhandle_sign: (a: number, b: number, c: number) => [number, number, number, number];
    readonly identitykeypair_clear: (a: number) => void;
    readonly identitykeypair_public: (a: number) => [number, number];
    readonly identitykeypair_secret: (a: number) => [number, number];
    readonly identitykeypair_sign: (a: number, b: number, c: number) => [number, number, number, number];
    readonly identitypublichandle_from_bytes: (a: number, b: number) => [number, number, number];
    readonly identitypublichandle_verify: (a: number, b: number, c: number, d: number, e: number) => [number, number];
    readonly import_secret_handle: (a: number, b: number) => number;
    readonly initiatedauthsession_handshake: (a: number) => [number, number];
    readonly initiatedauthsession_take_session: (a: number) => [number, number, number];
    readonly initiatedsession_handshake: (a: number) => [number, number];
    readonly initiatedsession_take_session: (a: number) => [number, number, number];
    readonly keypair: () => [number, number, number];
    readonly keypair_level: (a: number, b: number) => [number, number, number];
    readonly keypair_public: (a: number) => [number, number];
    readonly keypair_secret: (a: number) => [number, number];
    readonly keypair_take_secret_handle: (a: number) => number;
    readonly keypair_with_suite: (a: number) => [number, number, number];
    readonly liteephemeralpool_create: (a: number, b: number) => [number, number, number];
    readonly liteephemeralpool_encrypt: (a: number, b: number, c: number) => [number, number, number, number];
    readonly liteephemeralpool_remaining: (a: number) => number;
    readonly publickeyhandle_encrypt: (a: number, b: number, c: number) => [number, number, number, number];
    readonly publickeyhandle_encrypt_authenticated: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly publickeyhandle_encrypt_padded: (a: number, b: number, c: number) => [number, number, number, number];
    readonly publickeyhandle_encrypt_with_context: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly publickeyhandle_fingerprint: (a: number) => [number, number];
    readonly publickeyhandle_from_bytes: (a: number, b: number) => [number, number, number];
    readonly publickeyhandle_level: (a: number) => [number, number];
    readonly publickeyhandle_session_initiate: (a: number) => [number, number, number];
    readonly publickeyhandle_session_initiate_with_suite: (a: number, b: number) => [number, number, number];
    readonly secretkeyhandle_auth_session_accept: (a: number, b: number, c: number, d: number, e: number, f: number, g: bigint, h: bigint) => [number, number, number];
    readonly secretkeyhandle_clear: (a: number) => void;
    readonly secretkeyhandle_decrypt: (a: number, b: number, c: number) => [number, number, number, number];
    readonly secretkeyhandle_decrypt_authenticated: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly secretkeyhandle_decrypt_with_context: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly secretkeyhandle_decrypt_with_min_level: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly secretkeyhandle_export_secret: (a: number) => [number, number];
    readonly secretkeyhandle_session_accept: (a: number, b: number, c: number) => [number, number, number];
    readonly session_accept: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly session_epoch: (a: number) => bigint;
    readonly session_initiate: (a: number, b: number) => [number, number, number];
    readonly session_initiate_with_suite: (a: number, b: number, c: number) => [number, number, number];
    readonly session_recv: (a: number, b: number, c: number) => [number, number, number, number];
    readonly session_recv_rekey_offer: (a: number, b: number, c: number) => [number, number, number, number];
    readonly session_recv_rekey_response: (a: number, b: number, c: number) => [number, number];
    readonly session_rekey_offer: (a: number) => [number, number, number, number];
    readonly session_send: (a: number, b: number, c: number) => [number, number, number, number];
    readonly sign: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly unwrap_secret: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly upgrade_secret_blob: (a: number, b: number) => [number, number, number, number];
    readonly verify: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number];
    readonly wrap_secret: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
