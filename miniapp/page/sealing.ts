/**
 * Encrypts notes between two Holochain identities with libsodium's crypto_box
 * (X25519, XSalsa20-Poly1305), through HWC's key store.
 *
 * The encryption key is derived from the identity key, so there is no separate
 * key for a server to swap. Both people derive the same shared secret, so the
 * sender can reopen their own notes. crypto_box also proves the note came from
 * the other person. There is no forward secrecy: a stolen key opens old notes.
 */
import type { LairClient } from "@holo-host/lair";
import { decode, encode } from "@msgpack/msgpack";
import sodium from "libsodium-wrappers";
import { rawKey } from "./conductor";

export const MAX_NOTE_CHARS = 2000;
const VERSION = 1;
const NONCE_BYTES = 24;
/** Lengths are rounded up to this, so the size reveals little about the text. */
const PAD_TO = 256;

type Contents = { network: string; from: string; to: string; text: string };

const boxKey = (agent: string): Uint8Array => sodium.crypto_sign_ed25519_pk_to_curve25519(rawKey(agent));

export async function seal(lair: LairClient, contents: Contents): Promise<Uint8Array> {
  await sodium.ready;
  const padded = sodium.pad(encode(contents), PAD_TO);
  const { nonce, cipher } = await lair.cryptoBoxByPubKey(
    boxKey(contents.to) as never,
    rawKey(contents.from) as never,
    padded,
  );
  return Uint8Array.from([VERSION, ...nonce, ...cipher]);
}

/** Throws unless the note was sealed by `from`, for `to`, on this network. */
export async function open(
  lair: LairClient,
  me: string,
  envelope: Omit<Contents, "text">,
  sealed: Uint8Array,
): Promise<string> {
  await sodium.ready;
  if (sealed[0] !== VERSION) throw new Error("This note needs a newer version of the app");
  const other = envelope.from === me ? envelope.to : envelope.from;
  const nonce = sealed.slice(1, 1 + NONCE_BYTES);
  const padded = await lair.cryptoBoxOpenByPubKey(
    boxKey(other) as never,
    rawKey(me) as never,
    nonce as never,
    sealed.slice(1 + NONCE_BYTES) as never,
  );
  const contents = decode(sodium.unpad(padded, PAD_TO)) as Contents;
  // The network says who wrote it, but only what's inside the seal can be trusted
  if (contents.network !== envelope.network || contents.from !== envelope.from || contents.to !== envelope.to) {
    throw new Error("This note was tampered with");
  }
  return contents.text;
}

/** Identifies a sealed note, so a copy of an old one can be spotted. */
export const sealId = (sealed: Uint8Array) => sodium.to_hex(sealed.slice(1, 1 + NONCE_BYTES));

/** 30 digits that identify one person's key. */
function keyDigits(agent: string): string {
  const input = new Uint8Array([...sodium.from_string("private-notes safety code v1"), ...rawKey(agent)]);
  const hash: Uint8Array = sodium.crypto_generichash(64, input, null);
  let digits = "";
  for (let i = 0; i < 6; i++) {
    const chunk = hash.slice(i * 5, i * 5 + 5).reduce((total, byte) => total * 256 + byte, 0);
    digits += String(chunk % 100_000).padStart(5, "0");
  }
  return digits;
}

/** Twelve groups of five digits. Both people see the same code. */
export async function safetyCode(a: string, b: string): Promise<string[]> {
  await sodium.ready;
  return [keyDigits(a), keyDigits(b)].sort().join("").match(/.{5}/g)!;
}
