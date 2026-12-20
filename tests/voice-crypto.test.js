import { test } from "node:test";
import assert from "node:assert/strict";
import {
  VOICE_SEAL_OVERHEAD,
  deriveVoiceKey,
  groupSecret,
  openFrame,
  sealFrame,
} from "../js/voice-crypto.js";

const voice = Uint8Array.from({ length: 640 }, (_, i) => (i * 7) & 0xff);

test("the key comes from the group name the way the server compares it", () => {
  assert.equal(groupSecret("  KÄYTTÖ "), "käyttö");
  assert.equal(groupSecret("ka\u0308ytto\u0308"), "käyttö", "NFC");
});

test("a frame sealed with a group's key opens with the same name, whatever the case", async () => {
  const a = await deriveVoiceKey("Kahvila-Ajo"),
    b = await deriveVoiceKey("kahvila-ajo");
  const sealed = await sealFrame(a, voice);
  assert.equal(sealed.length, voice.length + VOICE_SEAL_OVERHEAD);
  assert.deepEqual(await openFrame(b, sealed), voice);
});

test("the voice is not readable in the sealed frame, and every frame differs", async () => {
  const k = await deriveVoiceKey("ride-1"),
    one = await sealFrame(k, voice),
    two = await sealFrame(k, voice);
  assert.notDeepEqual(one, two, "fresh IV each time");
  const text = Buffer.from(one.subarray(12)).toString("latin1");
  assert.ok(
    !text.includes(Buffer.from(voice.subarray(0, 16)).toString("latin1")),
  );
});

test("another group's key, a damaged frame or a plain frame does not open", async () => {
  const mine = await deriveVoiceKey("ride-1"),
    other = await deriveVoiceKey("ride-2"),
    sealed = await sealFrame(mine, voice);
  assert.equal(await openFrame(other, sealed), null);
  const bent = sealed.slice();
  bent[40] ^= 1;
  assert.equal(await openFrame(mine, bent), null);
  assert.equal(await openFrame(mine, voice), null, "unencrypted old app frame");
  assert.equal(await openFrame(mine, new Uint8Array(10)), null);
  assert.equal(await openFrame(null, sealed), null);
  assert.equal(await deriveVoiceKey(""), null);
});
