import { deflateSync } from "fflate";
import { describe, expect, it } from "vitest";

import {
  SHARE_COMPRESSED_BYTE_LIMIT,
  SHARE_FRAGMENT_CHARACTER_LIMIT,
  SHARE_FRAGMENT_PREFIX,
  SHARE_PAYLOAD_CHARACTER_LIMIT,
  SHARE_SOURCE_BYTE_LIMIT,
  ShareFragmentError,
  decodeShareFragment,
  encodeShareFragment,
  type ShareFragmentErrorKind,
} from "../../../src/browser/share";

const BASE64URL =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

function base64url(bytes: Uint8Array): string {
  let result = "";
  for (let index = 0; index < bytes.length; index += 3) {
    const value =
      (bytes[index] << 16) |
      ((bytes[index + 1] ?? 0) << 8) |
      (bytes[index + 2] ?? 0);
    result += BASE64URL[(value >>> 18) & 63];
    result += BASE64URL[(value >>> 12) & 63];
    if (index + 1 < bytes.length) {
      result += BASE64URL[(value >>> 6) & 63];
    }
    if (index + 2 < bytes.length) {
      result += BASE64URL[value & 63];
    }
  }
  return result;
}

function fragmentForCompressed(bytes: Uint8Array): string {
  return `${SHARE_FRAGMENT_PREFIX}${base64url(bytes)}`;
}

function fragmentForBytes(bytes: Uint8Array): string {
  return fragmentForCompressed(deflateSync(bytes, { level: 9 }));
}

function expectShareError(
  action: () => unknown,
  kind: ShareFragmentErrorKind,
): void {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(ShareFragmentError);
    expect((error as ShareFragmentError).kind).toBe(kind);
    return;
  }
  throw new Error(`Expected ShareFragmentError kind ${kind}`);
}

function storedFinalBlock(source: Uint8Array): Uint8Array {
  if (source.length > 0xffff) {
    throw new RangeError("A stored DEFLATE block holds at most 65535 bytes.");
  }
  const compressed = new Uint8Array(source.length + 5);
  compressed[0] = 1;
  compressed[1] = source.length & 0xff;
  compressed[2] = source.length >>> 8;
  const complement = (~source.length) & 0xffff;
  compressed[3] = complement & 0xff;
  compressed[4] = complement >>> 8;
  compressed.set(source, 5);
  return compressed;
}

describe("share fragment codec", () => {
  it("round-trips exact strict UTF-8 including supplementary scalars", () => {
    const source = "place 🐉 {\n  token: '東京'\n}\n";

    const fragment = encodeShareFragment(source);

    expect(fragment).toMatch(/^#petrinet=v1\.[A-Za-z0-9_-]+$/);
    expect(fragment.slice(SHARE_FRAGMENT_PREFIX.length)).not.toContain("=");
    expect(decodeShareFragment(fragment)).toBe(source);
    expect(encodeShareFragment(source)).toBe(fragment);
  });

  it("preserves a leading byte-order mark as exact source text", () => {
    const source = "\uFEFFnet Bom {\n}\n";

    expect(decodeShareFragment(encodeShareFragment(source))).toBe(source);
  });

  it("preserves empty source and distinguishes LF from CRLF deterministically", () => {
    expect(decodeShareFragment(encodeShareFragment(""))).toBe("");
    const lf = encodeShareFragment("a\nb\n");
    const crlf = encodeShareFragment("a\r\nb\r\n");

    expect(lf).not.toBe(crlf);
    expect(decodeShareFragment(lf)).toBe("a\nb\n");
    expect(decodeShareFragment(crlf)).toBe("a\r\nb\r\n");
  });

  it("accepts the exact inflated-source boundary and rejects one byte over", () => {
    const exact = "😀".repeat(SHARE_SOURCE_BYTE_LIMIT / 4);

    expect(decodeShareFragment(encodeShareFragment(exact))).toBe(exact);
    expectShareError(
      () => encodeShareFragment(`${exact}a`),
      "inflated-source-limit",
    );
  });

  it("rejects an encodable source whose level-9 output exceeds the compressed cap", () => {
    let state = 0x12345678;
    const characters: string[] = [];
    for (let index = 0; index < 70_000; index += 1) {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      characters.push(String.fromCharCode(32 + ((state >>> 0) % 95)));
    }

    expectShareError(
      () => encodeShareFragment(characters.join("")),
      "compressed-limit",
    );
  });

  it("rejects isolated JavaScript surrogates instead of replacing them", () => {
    expectShareError(() => encodeShareFragment("\ud800"), "invalid-utf8");
    expectShareError(() => encodeShareFragment("\udc00"), "invalid-utf8");
    expectShareError(() => encodeShareFragment("\ud800x"), "invalid-utf8");
  });

  it("accepts exact compressed, payload, and complete-fragment boundaries", () => {
    const source = new Uint8Array(SHARE_COMPRESSED_BYTE_LIMIT - 5).fill(0x61);
    const fragment = fragmentForCompressed(storedFinalBlock(source));

    expect(fragment.length - SHARE_FRAGMENT_PREFIX.length).toBe(
      SHARE_PAYLOAD_CHARACTER_LIMIT,
    );
    expect(fragment.length).toBe(SHARE_FRAGMENT_CHARACTER_LIMIT);
    expect(decodeShareFragment(fragment)).toBe("a".repeat(source.length));
  });

  it("rejects a raw stream one compressed byte over the boundary", () => {
    const source = new Uint8Array(SHARE_COMPRESSED_BYTE_LIMIT - 4).fill(0x61);
    const compressed = storedFinalBlock(source);
    expect(compressed).toHaveLength(SHARE_COMPRESSED_BYTE_LIMIT + 1);

    expectShareError(
      () => decodeShareFragment(fragmentForCompressed(compressed)),
      "compressed-limit",
    );
  });

  it("rejects one character over payload and complete-fragment limits first", () => {
    const payload = "A".repeat(SHARE_PAYLOAD_CHARACTER_LIMIT + 1);
    expectShareError(
      () => decodeShareFragment(`${SHARE_FRAGMENT_PREFIX}${payload}`),
      "compressed-limit",
    );
    expect(`${SHARE_FRAGMENT_PREFIX}${payload}`.length).toBe(
      SHARE_FRAGMENT_CHARACTER_LIMIT + 1,
    );
  });

  it("rejects non-ASCII, standard alphabet, padding, and impossible lengths", () => {
    expectShareError(
      () => decodeShareFragment(`${SHARE_FRAGMENT_PREFIX}é`),
      "malformed-base64",
    );
    for (const payload of ["+w", "_w/", "AwA=", "A"]) {
      expectShareError(
        () => decodeShareFragment(`${SHARE_FRAGMENT_PREFIX}${payload}`),
        "malformed-base64",
      );
    }
  });

  it("rejects non-canonical unused base64url bits", () => {
    expect(decodeShareFragment(`${SHARE_FRAGMENT_PREFIX}AwA`)).toBe("");
    expectShareError(
      () => decodeShareFragment(`${SHARE_FRAGMENT_PREFIX}AwB`),
      "malformed-base64",
    );
  });

  it("rejects truncated, invalid, empty, and trailing raw-DEFLATE data", () => {
    const valid = deflateSync(new TextEncoder().encode("hello"), { level: 9 });

    expectShareError(
      () => decodeShareFragment(fragmentForCompressed(valid.subarray(0, 3))),
      "malformed-deflate",
    );
    expectShareError(
      () => decodeShareFragment(fragmentForCompressed(Uint8Array.of(0xff))),
      "malformed-deflate",
    );
    expectShareError(
      () => decodeShareFragment(SHARE_FRAGMENT_PREFIX),
      "malformed-deflate",
    );
    expectShareError(
      () =>
        decodeShareFragment(
          fragmentForCompressed(Uint8Array.of(...valid, 0)),
        ),
      "malformed-deflate",
    );
    expectShareError(
      () =>
        decodeShareFragment(
          fragmentForCompressed(
            Uint8Array.of(...storedFinalBlock(Uint8Array.of(0x61)), 0),
          ),
        ),
      "malformed-deflate",
    );
  });

  it("stops a highly compressible source at the inflated byte limit", () => {
    const bomb = deflateSync(
      new Uint8Array(SHARE_SOURCE_BYTE_LIMIT + 1).fill(0x61),
      { level: 9 },
    );
    expect(bomb.length).toBeLessThan(SHARE_COMPRESSED_BYTE_LIMIT);

    expectShareError(
      () => decodeShareFragment(fragmentForCompressed(bomb)),
      "inflated-source-limit",
    );
  });

  it("rejects invalid and surrogate UTF-8 after successful inflation", () => {
    expectShareError(
      () => decodeShareFragment(fragmentForBytes(Uint8Array.of(0xc0, 0xaf))),
      "invalid-utf8",
    );
    expectShareError(
      () => decodeShareFragment(fragmentForBytes(Uint8Array.of(0xed, 0xa0, 0x80))),
      "invalid-utf8",
    );
  });

  it("rejects every fragment form other than exact supported v1", () => {
    for (const fragment of [
      "#petrinet=v2.AwA",
      "#petrinet=v1",
      "#other=v1.AwA",
      "petrinet=v1.AwA",
    ]) {
      expectShareError(() => decodeShareFragment(fragment), "unsupported-version");
    }
  });
});
