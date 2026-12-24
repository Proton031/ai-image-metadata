// Byte-level builders for small but real PNG, JPEG, WebP and EXIF files.
import * as zlib from "node:zlib";

const { deflateSync } = zlib;

export const latin1 = (text) => Uint8Array.from(text, (c) => c.charCodeAt(0));
export const cat = (...parts) => Uint8Array.from(parts.flatMap((part) => Array.from(typeof part === "string" ? latin1(part) : part)));
export const be16 = (n) => [(n >> 8) & 0xff, n & 0xff];
export const be32 = (n) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
export const le32 = (n) => be32(n).reverse();

/** zlib.crc32 where Node has it (22+), otherwise a plain bitwise CRC-32. */
export function crc32(bytes) {
  if (zlib.crc32) return zlib.crc32(bytes);
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// ---------- PNG ----------

export function chunk(type, data) {
  const head = Buffer.concat([Buffer.from(type, "latin1"), Buffer.from(data)]);
  return Buffer.concat([Buffer.from(be32(data.length)), head, Buffer.from(be32(crc32(head)))]);
}
/** tEXt as Pillow's PngInfo.add_text writes it: keyword, NUL, latin-1 text. */
export const tEXt = (keyword, text) => chunk("tEXt", Buffer.from(`${keyword}\0${text}`, "latin1"));
/** Uncompressed iTXt, which Pillow uses when the text is not latin-1. */
export const iTXt = (keyword, text) => chunk("iTXt", Buffer.concat([Buffer.from(`${keyword}\0\0\0\0\0`, "latin1"), Buffer.from(text, "utf8")]));
export const zTXt = (keyword, text) => chunk("zTXt", Buffer.concat([Buffer.from(`${keyword}\0\0`, "latin1"), deflateSync(text)]));

const IDAT_DATA = deflateSync(Uint8Array.from([0, 255, 0, 0, 0, 255, 0, 0, 0, 0, 255, 255, 255, 255]));
/** A valid 2x2 RGB PNG with the given extra chunks before IDAT. */
export function png(...extra) {
  return new Uint8Array(Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", [...be32(2), ...be32(2), 8, 2, 0, 0, 0]),
    ...extra,
    chunk("IDAT", IDAT_DATA),
    chunk("IEND", []),
  ]));
}
export function pngChunks(bytes) {
  const b = Buffer.from(bytes);
  const chunks = [];
  for (let p = 8; p + 12 <= b.length;) {
    const end = p + 12 + b.readUInt32BE(p);
    chunks.push({ type: b.toString("latin1", p + 4, p + 8), data: b.subarray(p + 8, end - 4), size: end - p, crcOk: crc32(b.subarray(p + 4, end - 4)) === b.readUInt32BE(end - 4) });
    p = end;
  }
  return chunks;
}

// ---------- EXIF ----------

const utf16 = (text, big) => {
  const b = Buffer.from(text, "utf16le");
  return big ? b.swap16() : b;
};
/** EXIF UserComment value: "UNICODE\0" + UTF-16, as piexif writes it (big-endian). */
export const unicodeComment = (text, big = true) => cat("UNICODE\0", utf16(text, big));

/** TIFF block with an optional IFD0 Orientation and an optional Exif IFD UserComment. */
export function tiff({ orientation, comment, little = false }) {
  const n16 = (n) => (little ? be16(n).reverse() : be16(n));
  const n32 = (n) => (little ? le32(n) : be32(n));
  const count = (orientation ? 1 : 0) + (comment ? 1 : 0);
  const exifIfd = 8 + 2 + 12 * count + 4;
  return cat(
    little ? "II" : "MM", n16(42), n32(8), n16(count),
    orientation ? [...n16(0x0112), ...n16(3), ...n32(1), ...n16(orientation), 0, 0] : [],
    comment ? [...n16(0x8769), ...n16(4), ...n32(1), ...n32(exifIfd)] : [],
    n32(0),
    comment ? cat(n16(1), n16(0x9286), n16(7), n32(comment.length), n32(exifIfd + 18), n32(0), comment) : [],
  );
}

// ---------- JPEG ----------

export const segment = (marker, payload) => cat([0xff, marker], be16(payload.length + 2), payload);
export const JFIF = segment(0xe0, cat("JFIF\0", [1, 2, 0, 0, 1, 0, 1, 0, 0]));
export const exifSegment = (tiffBytes) => segment(0xe1, cat("Exif\0\0", tiffBytes));
export const xmpSegment = (xmp) => segment(0xe1, cat("http://ns.adobe.com/xap/1.0/\0", xmp));
export const ICC_SEGMENT = segment(0xe2, cat("ICC_PROFILE\0", [1, 1], new Array(40).fill(7)));
export const c2paSegment = (claim = "") => segment(0xeb, cat("JP", [0, 1], be32(1), be32(40), "jumb", be32(32), "jumdc2pa", new Array(12).fill(0), [3], "c2pa\0", claim));
/** Scan with a stuffed 0xFF00 and a restart marker, then EOI. */
export const SCAN = cat(segment(0xda, [1, 1, 0, 0, 63, 0]), [0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56, 0x78, 0xff, 0xd9]);
export const jpeg = (...segments) => cat([0xff, 0xd8], ...segments, segment(0xdb, [0, ...new Array(64).fill(1)]), segment(0xc0, [8, 0, 8, 0, 8, 1, 1, 0x11, 0]), SCAN);
export function jpegMarkers(bytes) {
  const markers = [];
  for (let i = 2; bytes[i] === 0xff && bytes[i + 1] !== 0xda; i += 2 + (bytes[i + 2] << 8 | bytes[i + 3])) markers.push(bytes[i + 1]);
  return markers;
}

// ---------- WebP ----------

export const webpChunk = (fourcc, data) => cat(fourcc, le32(data.length), data, data.length % 2 ? [0] : []);
export const VP8 = webpChunk("VP8 ", new Array(15).fill(9));
export const vp8x = (flags) => webpChunk("VP8X", [flags, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
export function webp(...chunks) {
  const body = cat("WEBP", ...chunks);
  return cat("RIFF", le32(body.length), body);
}
export function webpInfo(bytes) {
  const b = Buffer.from(bytes);
  const fourccs = [];
  let flags = null;
  let p = 12;
  while (p + 8 <= b.length) {
    const size = b.readUInt32LE(p + 4);
    fourccs.push(b.toString("latin1", p, p + 4));
    if (fourccs.at(-1) === "VP8X") flags = b[p + 8];
    p += 8 + size + (size & 1);
  }
  return { riffSize: b.readUInt32LE(4), fourccs, flags, end: p };
}

// ---------- CBOR ----------

/** A CBOR text string. */
export const cbor = (text) => cat(text.length < 24 ? [0x60 + text.length] : [0x78, text.length], text);
