// Intercom encryption: every voice frame is sealed with AES-256-GCM before it
// leaves the phone and opened on the other riders' phones. The key comes from
// the group name (PBKDF2), so only riders who typed the same name can hear
// each other. The server just passes the bytes on.
//
// Frame on the wire after the type byte (and the speaker tag from the server):
//   12 bytes random IV + AES-GCM(ciphertext + 16 byte tag) of the 640 mu-law bytes
//
// Note: riders join a group by its name, so the server knows the name too. This
// keeps the voice from anyone else who sees the traffic, and from riders of
// other groups, but a weak or guessable name is a weak key.
export const VOICE_IV_LEN = 12,
  VOICE_TAG_BYTES = 16,
  VOICE_SEAL_OVERHEAD = VOICE_IV_LEN + VOICE_TAG_BYTES;

const SALT = "kafferacer-intercom-v1",
  AAD = new TextEncoder().encode("kafferacer-voice-v1"),
  ITERATIONS = 100000;

// The name the way the server compares it (NFC, lower case).
export const groupSecret = (name) =>
  String(name ?? "")
    .normalize("NFC")
    .trim()
    .toLowerCase();

export async function deriveVoiceKey(name, subtle = globalThis.crypto?.subtle) {
  const secret = groupSecret(name);
  if (!secret || !subtle) return null;
  const base = await subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return subtle.deriveKey(
    {
      name: "PBKDF2",
      salt: new TextEncoder().encode(SALT),
      iterations: ITERATIONS,
      hash: "SHA-256",
    },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

// mu-law bytes -> IV + ciphertext
export async function sealFrame(key, plain, c = globalThis.crypto) {
  const iv = c.getRandomValues(new Uint8Array(VOICE_IV_LEN)),
    sealed = new Uint8Array(
      await c.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: AAD },
        key,
        plain,
      ),
    ),
    out = new Uint8Array(VOICE_IV_LEN + sealed.length);
  out.set(iv, 0);
  out.set(sealed, VOICE_IV_LEN);
  return out;
}

// IV + ciphertext -> mu-law bytes, or null when it was not sealed with this key
// (another group, a rider on an older app, or a damaged frame).
export async function openFrame(key, bytes, c = globalThis.crypto) {
  if (!key || bytes.length <= VOICE_SEAL_OVERHEAD) return null;
  try {
    return new Uint8Array(
      await c.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: bytes.subarray(0, VOICE_IV_LEN),
          additionalData: AAD,
        },
        key,
        bytes.subarray(VOICE_IV_LEN),
      ),
    );
  } catch {
    return null;
  }
}
