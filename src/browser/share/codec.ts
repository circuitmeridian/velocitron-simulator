import { deflateSync, Inflate } from "fflate";

export const SHARE_FRAGMENT_PREFIX = "#petrinet=v1.";
export const SHARE_SOURCE_BYTE_LIMIT = 262_144;
export const SHARE_COMPRESSED_BYTE_LIMIT = 49_152;
export const SHARE_PAYLOAD_CHARACTER_LIMIT = 65_536;
export const SHARE_FRAGMENT_CHARACTER_LIMIT = 65_549;

export const SHARE_FRAGMENT_ERROR_KINDS = [
  "unsupported-version",
  "malformed-base64",
  "malformed-deflate",
  "invalid-utf8",
  "compressed-limit",
  "inflated-source-limit",
] as const;

export type ShareFragmentErrorKind =
  (typeof SHARE_FRAGMENT_ERROR_KINDS)[number];

const ERROR_MESSAGES: Readonly<Record<ShareFragmentErrorKind, string>> = {
  "compressed-limit": "The compressed share payload exceeds the byte limit.",
  "inflated-source-limit": "The shared source exceeds the byte limit.",
  "invalid-utf8": "The shared source is not strict UTF-8.",
  "malformed-base64": "The share payload is not canonical base64url.",
  "malformed-deflate": "The share payload is not one complete raw-DEFLATE stream.",
  "unsupported-version": "The share fragment version is not supported.",
};

export class ShareFragmentError extends Error {
  readonly kind: ShareFragmentErrorKind;

  constructor(kind: ShareFragmentErrorKind) {
    super(ERROR_MESSAGES[kind]);
    this.name = "ShareFragmentError";
    this.kind = kind;
  }
}

const BASE64URL_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const BASE64URL_VALUES = new Int16Array(128).fill(-1);
for (let index = 0; index < BASE64URL_ALPHABET.length; index += 1) {
  BASE64URL_VALUES[BASE64URL_ALPHABET.charCodeAt(index)] = index;
}

interface FflateInflateState {
  f?: number;
  l?: unknown;
  p?: number;
}

interface InspectableInflate {
  p: Uint8Array;
  s: FflateInflateState;
  push(chunk: Uint8Array, final?: boolean): void;
}

function fail(kind: ShareFragmentErrorKind): never {
  throw new ShareFragmentError(kind);
}

function strictUtf8Bytes(source: string): Uint8Array {
  let byteLength = 0;

  for (let index = 0; index < source.length; index += 1) {
    const codeUnit = source.charCodeAt(index);
    if (codeUnit <= 0x7f) {
      byteLength += 1;
    } else if (codeUnit <= 0x7ff) {
      byteLength += 2;
    } else if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      const lowSurrogate = source.charCodeAt(index + 1);
      if (!(lowSurrogate >= 0xdc00 && lowSurrogate <= 0xdfff)) {
        fail("invalid-utf8");
      }
      byteLength += 4;
      index += 1;
    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      fail("invalid-utf8");
    } else {
      byteLength += 3;
    }

    if (byteLength > SHARE_SOURCE_BYTE_LIMIT) {
      fail("inflated-source-limit");
    }
  }

  return new TextEncoder().encode(source);
}

function encodeBase64url(bytes: Uint8Array): string {
  const parts: string[] = [];
  const chunk: string[] = [];

  for (let index = 0; index < bytes.length; index += 3) {
    const first = bytes[index];
    const second = bytes[index + 1];
    const third = bytes[index + 2];
    const value =
      (first << 16) |
      ((second ?? 0) << 8) |
      (third ?? 0);

    chunk.push(
      BASE64URL_ALPHABET[(value >>> 18) & 63],
      BASE64URL_ALPHABET[(value >>> 12) & 63],
    );
    if (second !== undefined) {
      chunk.push(BASE64URL_ALPHABET[(value >>> 6) & 63]);
    }
    if (third !== undefined) {
      chunk.push(BASE64URL_ALPHABET[value & 63]);
    }

    if (chunk.length >= 8_192) {
      parts.push(chunk.join(""));
      chunk.length = 0;
    }
  }

  parts.push(chunk.join(""));
  return parts.join("");
}

function decodeCanonicalBase64url(payload: string): Uint8Array {
  if (payload.length % 4 === 1) {
    fail("malformed-base64");
  }

  for (let index = 0; index < payload.length; index += 1) {
    const code = payload.charCodeAt(index);
    if (code >= BASE64URL_VALUES.length || BASE64URL_VALUES[code] < 0) {
      fail("malformed-base64");
    }
  }

  const remainder = payload.length % 4;
  if (
    (remainder === 2 &&
      (BASE64URL_VALUES[payload.charCodeAt(payload.length - 1)] & 15) !== 0) ||
    (remainder === 3 &&
      (BASE64URL_VALUES[payload.charCodeAt(payload.length - 1)] & 3) !== 0)
  ) {
    fail("malformed-base64");
  }

  const decodedLength = Math.floor((payload.length * 6) / 8);
  const decoded = new Uint8Array(decodedLength);
  let outputIndex = 0;

  for (let index = 0; index < payload.length; index += 4) {
    const first = BASE64URL_VALUES[payload.charCodeAt(index)];
    const second = BASE64URL_VALUES[payload.charCodeAt(index + 1)];
    const third =
      index + 2 < payload.length
        ? BASE64URL_VALUES[payload.charCodeAt(index + 2)]
        : 0;
    const fourth =
      index + 3 < payload.length
        ? BASE64URL_VALUES[payload.charCodeAt(index + 3)]
        : 0;
    const value = (first << 18) | (second << 12) | (third << 6) | fourth;

    decoded[outputIndex] = value >>> 16;
    outputIndex += 1;
    if (outputIndex < decodedLength) {
      decoded[outputIndex] = value >>> 8;
      outputIndex += 1;
    }
    if (outputIndex < decodedLength) {
      decoded[outputIndex] = value;
      outputIndex += 1;
    }
  }

  return decoded;
}

function inflateBounded(compressed: Uint8Array): Uint8Array {
  const chunks: Uint8Array[] = [];
  let inflatedLength = 0;
  const inflate = new Inflate((chunk) => {
    if (inflatedLength + chunk.length > SHARE_SOURCE_BYTE_LIMIT) {
      fail("inflated-source-limit");
    }
    if (chunk.length > 0) {
      chunks.push(chunk);
      inflatedLength += chunk.length;
    }
  }) as unknown as InspectableInflate;

  try {
    // Small input chunks bound the amount a malicious stream can expand before
    // the output callback stops it, without accumulating an incomplete stream
    // one byte at a time.
    for (let offset = 0; offset < compressed.length; offset += 32) {
      inflate.push(compressed.subarray(offset, offset + 32));
    }
    inflate.push(new Uint8Array(), true);
  } catch (error) {
    if (error instanceof ShareFragmentError) {
      throw error;
    }
    fail("malformed-deflate");
  }

  const bitOffset = inflate.s.p ?? 0;
  const expectedRemainderBytes = bitOffset === 0 ? 0 : 1;
  if (
    inflate.s.f !== 1 ||
    inflate.s.l != null ||
    inflate.p.length !== expectedRemainderBytes
  ) {
    fail("malformed-deflate");
  }

  const inflated = new Uint8Array(inflatedLength);
  let outputOffset = 0;
  for (const chunk of chunks) {
    inflated.set(chunk, outputOffset);
    outputOffset += chunk.length;
  }
  return inflated;
}

function decodeStrictUtf8(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    fail("invalid-utf8");
  }
}

export function encodeShareFragment(source: string): string {
  const sourceBytes = strictUtf8Bytes(source);
  const compressed = deflateSync(sourceBytes, { level: 9 });
  if (compressed.length > SHARE_COMPRESSED_BYTE_LIMIT) {
    fail("compressed-limit");
  }

  const payload = encodeBase64url(compressed);
  return `${SHARE_FRAGMENT_PREFIX}${payload}`;
}

export function decodeShareFragment(fragment: string): string {
  if (fragment.length > SHARE_FRAGMENT_CHARACTER_LIMIT) {
    fail("compressed-limit");
  }
  for (let index = 0; index < fragment.length; index += 1) {
    if (fragment.charCodeAt(index) > 0x7f) {
      fail("malformed-base64");
    }
  }

  if (!fragment.startsWith("#petrinet=")) {
    fail("unsupported-version");
  }
  const versionSeparator = fragment.indexOf(".", "#petrinet=".length);
  if (
    versionSeparator < 0 ||
    fragment.slice("#petrinet=".length, versionSeparator) !== "v1"
  ) {
    fail("unsupported-version");
  }

  const payload = fragment.slice(versionSeparator + 1);
  if (payload.length > SHARE_PAYLOAD_CHARACTER_LIMIT) {
    fail("compressed-limit");
  }
  const compressed = decodeCanonicalBase64url(payload);
  if (compressed.length > SHARE_COMPRESSED_BYTE_LIMIT) {
    fail("compressed-limit");
  }

  return decodeStrictUtf8(inflateBounded(compressed));
}
