/**
 * ai-image-metadata: read and strip the generation data that AI image tools
 * save in PNG, JPEG and WebP files.
 *
 * Pure byte-level code without dependencies. No function throws: input that is
 * not a readable image gives `null`, damaged input gives a best-effort result
 * with `warnings`. Stripping drops whole chunks or segments and copies the
 * image data byte for byte.
 *
 * What is recognised:
 * - AUTOMATIC1111 / Forge: PNG text "parameters", or EXIF UserComment in JPEG
 *   and WebP ("UNICODE\0" + UTF-16).
 * - ComfyUI: PNG text "prompt" (API graph) and "workflow" (UI graph).
 * - NovelAI: PNG text with Software "NovelAI", Description and Comment JSON.
 * - IPTC DigitalSourceType in XMP or C2PA data, and C2PA claim generator names.
 */

/** Largest JSON text that is parsed (ComfyUI prompt and workflow, NovelAI comment). */
export const MAX_JSON_CHARS = 2_000_000;
/** Largest text, XMP or C2PA payload that is decoded. */
const MAX_TEXT_BYTES = 8_000_000;
const MAX_SETTINGS = 200;
const MAX_OTHER_TEXTS = 50;
const MAX_SOURCE_TYPES = 20;

const AI_SOURCE_TYPES = ["trainedAlgorithmicMedia", "compositeWithTrainedAlgorithmicMedia"];

// ---------- byte helpers ----------

/** Any ArrayBuffer or typed array as a Uint8Array view, or null for other input. */
function toBytes(input) {
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  // The tag check also accepts an ArrayBuffer from another realm (iframe, vm, jsdom).
  if (Object.prototype.toString.call(input) === "[object ArrayBuffer]") return new Uint8Array(input);
  return null;
}

function ascii(bytes, start, length) {
  let out = "";
  const end = Math.min(bytes.length, start + length);
  for (let i = start; i < end; i++) out += String.fromCharCode(bytes[i]);
  return out;
}

function startsWith(bytes, offset, text) {
  if (offset + text.length > bytes.length) return false;
  for (let i = 0; i < text.length; i++) if (bytes[offset + i] !== text.charCodeAt(i)) return false;
  return true;
}

function indexOfAscii(bytes, text, from = 0, to = bytes.length) {
  const last = Math.min(to, bytes.length) - text.length;
  const first = text.charCodeAt(0);
  for (let i = from; i <= last; i++) if (bytes[i] === first && startsWith(bytes, i, text)) return i;
  return -1;
}

const utf8 = (bytes) => new TextDecoder().decode(bytes);

function latin1(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 8192) out += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return out;
}

const u16be = (b, p) => (b[p] << 8) | b[p + 1];
const u32be = (b, p) => ((b[p] << 24) | (b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3]) >>> 0;
const u32le = (b, p) => (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24)) >>> 0;
const be32 = (n) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const le32 = (n) => be32(n).reverse();

function concat(parts) {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function formatOf(b) {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpeg";
  if (b.length >= 8 && u32be(b, 0) === 0x89504e47 && u32be(b, 4) === 0x0d0a1a0a) return "png";
  if (b.length >= 12 && startsWith(b, 0, "RIFF") && startsWith(b, 8, "WEBP")) return "webp";
  return null;
}

// ---------- containers ----------
// Each parser returns the metadata-relevant parts as { start, end, kind, type, data }.
// `kind` is null for parts the image needs to decode, which are never removed.

function jpegKind(marker, data) {
  if (marker === 0xe1) {
    if (startsWith(data, 0, "Exif\0")) return "exif";
    return startsWith(data, 0, "http://ns.adobe.com/x") ? "xmp" : "other";
  }
  if (marker === 0xe2) return startsWith(data, 0, "ICC_PROFILE\0") ? "icc" : "other";
  if (marker === 0xeb) return "c2pa"; // APP11 JUMBF, the container of C2PA data
  // APP0 (JFIF) and APP14 (Adobe colour transform) are part of decoding.
  if (marker === 0xfe || (marker >= 0xe3 && marker <= 0xef && marker !== 0xee)) return "other";
  return null;
}

function parseJpeg(b) {
  const parts = [];
  let i = 2;
  while (i + 1 < b.length) {
    if (b[i] !== 0xff) break;
    let marker = b[i + 1];
    while (marker === 0xff && i + 2 < b.length) marker = b[++i + 1];
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      i += 2;
      continue;
    }
    if (marker === 0xd9 || i + 4 > b.length) break;
    const end = i + 2 + u16be(b, i + 2);
    if (end < i + 4 || end > b.length) break;
    if (marker === 0xda) {
      const imageEnd = findJpegEnd(b, end);
      return { parts, imageStart: i, imageEnd, complete: imageEnd > 0 };
    }
    const data = b.subarray(i + 4, end);
    parts.push({ start: i, end, kind: jpegKind(marker, data), type: "", data });
    i = end;
  }
  return { parts, imageStart: i, imageEnd: i, complete: false };
}

/** Offset just after EOI, skipping stuffed bytes, restarts and segments between scans; -1 if there is none. */
function findJpegEnd(b, from) {
  let j = from;
  while (j + 1 < b.length) {
    if (b[j] !== 0xff) {
      j++;
      continue;
    }
    const next = b[j + 1];
    if (next === 0xd9) return j + 2;
    if (next === 0xff) j++;
    else if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) j += 2;
    else if (j + 4 > b.length) return -1;
    else j += 2 + Math.max(u16be(b, j + 2), 2);
  }
  return -1;
}

const PNG_KEEP = new Set(["IHDR", "PLTE", "IDAT", "IEND", "tRNS", "gAMA", "cHRM", "sRGB", "pHYs", "sBIT", "bKGD", "hIST", "sPLT", "cICP", "mDCV", "cLLI", "acTL", "fcTL", "fdAT"]);

function pngKind(type, data) {
  if (PNG_KEEP.has(type)) return null;
  if (type === "eXIf") return "exif";
  if (type === "caBX") return "c2pa";
  if (type === "iCCP") return "icc";
  if (type === "iTXt" && startsWith(data, 0, "XML:com.adobe.xmp\0")) return "xmp";
  if (type === "tEXt" || type === "zTXt" || type === "iTXt") return "text";
  // Unknown critical chunks (uppercase first letter) are needed to decode; unknown ancillary ones are not.
  return type.charCodeAt(0) >= 0x61 ? "other" : null;
}

function parsePng(b) {
  const parts = [];
  let p = 8;
  while (p + 12 <= b.length) {
    const end = p + 12 + u32be(b, p);
    if (end > b.length) break;
    const type = ascii(b, p + 4, 4);
    const data = b.subarray(p + 8, end - 4);
    parts.push({ start: p, end, kind: pngKind(type, data), type, data });
    p = end;
    if (type === "IEND") return { parts, complete: true };
  }
  return { parts, complete: false };
}

const WEBP_KINDS = { "EXIF": "exif", "XMP ": "xmp", "ICCP": "icc", "C2PA": "c2pa" };

function parseWebp(b) {
  const parts = [];
  const declaredEnd = 8 + u32le(b, 4);
  const riffEnd = Math.min(b.length, declaredEnd);
  let p = 12;
  while (p + 8 <= riffEnd) {
    const size = u32le(b, p + 4);
    const dataEnd = p + 8 + size;
    if (dataEnd > b.length) return { parts, complete: false };
    const end = Math.min(b.length, dataEnd + (size & 1));
    const type = ascii(b, p, 4);
    parts.push({ start: p, end, kind: WEBP_KINDS[type] ?? null, type, data: b.subarray(p + 8, dataEnd) });
    p = end;
  }
  // One byte of tolerance: some writers leave out the padding byte of the last chunk or do not count it.
  return { parts, complete: Math.abs(p - declaredEnd) <= 1 };
}

const parseContainer = (bytes, format) => (format === "jpeg" ? parseJpeg(bytes) : format === "png" ? parsePng(bytes) : parseWebp(bytes));

/** Decodes a PNG text chunk. `text` is null when it is compressed (not inflated), damaged or too large. */
function pngText({ type, data }) {
  const zero = data.indexOf(0);
  if (zero < 0) return { keyword: latin1(data.subarray(0, 79)), text: null };
  const keyword = latin1(data.subarray(0, Math.min(zero, 79)));
  if (type === "zTXt" || data.length > MAX_TEXT_BYTES) return { keyword, text: null };
  if (type === "tEXt") return { keyword, text: latin1(data.subarray(zero + 1)) };
  // iTXt: compression flag, method, language tag NUL, translated keyword NUL, UTF-8 text.
  if (data[zero + 1] !== 0) return { keyword, text: null };
  const languageEnd = data.indexOf(0, zero + 3);
  const translatedEnd = languageEnd < 0 ? -1 : data.indexOf(0, languageEnd + 1);
  return { keyword, text: translatedEnd < 0 ? null : utf8(data.subarray(translatedEnd + 1)) };
}

// ---------- EXIF ----------

/** Orientation and UserComment from an EXIF payload (with or without the "Exif\0\0" prefix), or null. */
function readExif(payload) {
  const bytes = startsWith(payload, 0, "Exif\0") ? payload.subarray(6) : payload;
  const little = startsWith(bytes, 0, "II");
  if (bytes.length < 8 || (!little && !startsWith(bytes, 0, "MM"))) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (p) => view.getUint16(p, little);
  const u32 = (p) => view.getUint32(p, little);
  if (u16(2) !== 42) return null;

  /** Finds one tag in the IFD at `offset`; returns the position of its 12-byte entry, or -1. */
  function findTag(offset, tag) {
    if (offset < 8 || offset + 2 > bytes.length) return -1;
    const count = Math.min(u16(offset), Math.floor((bytes.length - offset - 2) / 12));
    for (let i = 0; i < count; i++) if (u16(offset + 2 + i * 12) === tag) return offset + 2 + i * 12;
    return -1;
  }
  /** A single SHORT or LONG value. */
  function number(entry) {
    if (entry < 0 || u32(entry + 4) < 1) return null;
    const type = u16(entry + 2);
    return type === 3 ? u16(entry + 8) : type === 4 ? u32(entry + 8) : null;
  }

  const ifd0 = u32(4);
  const orientation = number(findTag(ifd0, 0x0112));
  let userComment = null;
  const comment = findTag(number(findTag(ifd0, 0x8769)) ?? 0, 0x9286);
  if (comment >= 0) {
    const size = u32(comment + 4);
    const at = u32(comment + 8);
    if (size > 8 && size <= MAX_TEXT_BYTES && at + size <= bytes.length) userComment = userCommentText(bytes.subarray(at, at + size), little);
  }
  return { orientation, userComment };
}

/**
 * Decodes an EXIF UserComment: an 8-byte character-code prefix, then the text.
 * "UNICODE\0" is UTF-16. AUTOMATIC1111 (through piexif) writes it big-endian,
 * other writers may not, so the byte order is taken from the spaces (0x0020), which
 * infotext always has, and from the TIFF byte order when that is a tie.
 */
function userCommentText(raw, little) {
  const body = raw.subarray(8);
  let text;
  if (startsWith(raw, 0, "UNICODE\0")) {
    let high = 0;
    let low = 0;
    for (let i = 0; i + 1 < body.length; i += 2) {
      if (body[i] === 0 && body[i + 1] === 0x20) high++;
      else if (body[i] === 0x20 && body[i + 1] === 0) low++;
    }
    const bigEndian = high === low ? !little : high > low;
    text = new TextDecoder(bigEndian ? "utf-16be" : "utf-16le").decode(body.subarray(0, body.length - (body.length % 2)));
  } else text = startsWith(raw, 0, "ASCII\0\0\0") ? latin1(body) : utf8(body);
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 0) end--;
  return text.slice(0, end);
}

/** ImageMagick writes EXIF into PNG text as "Raw profile type exif": a hex dump after a length line. */
function rawProfileBytes(text) {
  const hex = text.trim().split("\n").slice(2).join("").replace(/\s+/g, "");
  if (hex.length < 16 || !/^[0-9a-fA-F]*$/.test(hex)) return null;
  const bytes = new Uint8Array(Math.floor(hex.length / 2));
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

// ---------- IPTC digital source type and C2PA ----------

function collectSourceTypes(text, into) {
  const add = (code) => {
    if (code && into.size < MAX_SOURCE_TYPES && /^[A-Za-z]{1,80}$/.test(code)) into.add(code);
  };
  for (const match of text.matchAll(/DigitalSourceType(?:\s*=\s*["']([^"']+)["']|\s+rdf:resource\s*=\s*["']([^"']+)["']|\s*>\s*([^<\s]+))/g)) {
    add((match[1] ?? match[2] ?? match[3]).trim().split("/").filter(Boolean).pop());
  }
  for (const match of text.matchAll(/digitalsourcetype\/([A-Za-z]+)/g)) add(match[1]);
}

/** Reads a CBOR text string (major type 3, definite length) starting at `p`. */
function cborText(bytes, p) {
  const head = bytes[p];
  let length;
  let start;
  if (head >= 0x60 && head <= 0x77) [length, start] = [head - 0x60, p + 1];
  else if (head === 0x78) [length, start] = [bytes[p + 1], p + 2];
  else if (head === 0x79) [length, start] = [u16be(bytes, p + 1), p + 3];
  else return null;
  return length <= 512 && start + length <= bytes.length ? utf8(bytes.subarray(start, start + length)) : null;
}

/**
 * Collects the claim generator names of a C2PA payload: the CBOR text value of
 * `claim_generator` and the `name` in `claim_generator_info`. The signature is
 * not checked.
 */
function collectClaimGenerators(payload, names) {
  const add = (name) => {
    const clean = name?.replace(/[\u0000-\u001f]/g, "").trim();
    // claim_generator often repeats the claim_generator_info name with a version ("app/1.0 lib/2.0").
    if (clean && names.length < 5 && !names.some((existing) => existing.includes(clean))) names.push(clean);
  };
  for (let at = indexOfAscii(payload, "claim_generator"); at >= 0; at = indexOfAscii(payload, "claim_generator", at + 1)) {
    if (payload[at - 1] === 0x6f) add(cborText(payload, at + 15));
    else if (payload[at - 1] === 0x74 && startsWith(payload, at, "claim_generator_info")) {
      const name = indexOfAscii(payload, "dname", at + 20, at + 400);
      if (name >= 0) add(cborText(payload, name + 5));
    }
  }
}

// ---------- AUTOMATIC1111 / Forge ----------

// Same pattern as AUTOMATIC1111's `re_param` in modules/infotext_utils.py, applied at one position (sticky).
const A1111_PAIR = /\s*(\w[\w \-/]+):\s*("(?:\\.|[^\\"])+"|[^,]*)(?:,|$)/y;
const A1111_RUN = /\s*[\w \-/]*/y;

/**
 * The [key, value] pairs of a settings line: the same results as `re_param.findall`, in linear time.
 * Scanning with a /g pattern is quadratic on a long line without settings, because every start
 * position re-reads the run of key characters after it. When no match starts at `pos`, none can
 * start inside that run unless the run ends in ":", so the scan jumps past it.
 */
function a1111SettingPairs(line) {
  const pairs = [];
  let pos = 0;
  while (pos < line.length) {
    A1111_PAIR.lastIndex = pos;
    const match = A1111_PAIR.exec(line);
    if (match) {
      pairs.push([match[1], match[2]]);
      pos = A1111_PAIR.lastIndex;
      continue;
    }
    A1111_RUN.lastIndex = pos;
    A1111_RUN.exec(line);
    const runEnd = A1111_RUN.lastIndex;
    let next = Math.max(pos + 1, runEnd);
    if (line[runEnd] === ":") {
      // A key can start at the first word character inside the run.
      for (let s = pos; s < runEnd - 1; s++) {
        if (/\w/.test(line[s])) {
          if (s > pos) next = s;
          break;
        }
      }
    }
    pos = next;
  }
  return pairs;
}

/**
 * Parses AUTOMATIC1111 / Forge "infotext": prompt lines, an optional "Negative prompt:" section and a
 * last line of "Key: value" pairs. Mirrors the web UI's `parse_generation_parameters`.
 * Returns null when there is no settings line (at least three pairs).
 */
export function parseA1111Parameters(text) {
  if (typeof text !== "string") return null;
  const lines = text.trim().split("\n");
  const pairs = a1111SettingPairs(lines.pop());
  if (pairs.length < 3) return null;
  const prompt = [];
  const rawPrompt = [];
  const negativePrompt = [];
  const rawNegativePrompt = [];
  let negative = false;
  for (const raw of lines) {
    let line = raw.trim();
    let exact = raw;
    if (line.startsWith("Negative prompt:")) {
      negative = true;
      line = line.slice(16).trim();
      exact = raw.trimStart().slice(16).trimStart();
    }
    (negative ? negativePrompt : prompt).push(line);
    (negative ? rawNegativePrompt : rawPrompt).push(exact);
  }
  const settings = [];
  for (const [key, rawValue] of pairs) {
    let value = rawValue.trim();
    if (value.length > 1 && value.startsWith('"') && value.endsWith('"')) {
      const parsed = safeJson(value);
      if (typeof parsed === "string") value = parsed;
    }
    addSetting(settings, key.trim(), value);
  }
  return {
    prompt: prompt.join("\n").trim(),
    negativePrompt: negativePrompt.join("\n").trim(),
    rawPrompt: rawPrompt.join("\n"),
    rawNegativePrompt: rawNegativePrompt.join("\n"),
    settings,
  };
}

function readA1111(infotext, source) {
  const parsed = parseA1111Parameters(infotext);
  // Require a typical setting, so an unrelated "Key: value" comment is not taken for infotext.
  if (!parsed?.settings.some(({ label }) => /^(Steps|Sampler|Seed|CFG scale)$/.test(label))) return null;
  return { source, infotext, prompt: parsed.prompt || null, negativePrompt: parsed.negativePrompt || null, settings: parsed.settings };
}

// ---------- JSON ----------

const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/** JSON.parse with a size cap; undefined for oversized or invalid JSON. */
function safeJson(text) {
  if (typeof text !== "string" || text.length > MAX_JSON_CHARS) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Like safeJson, but integers of 16 or more digits come back as strings with their exact digits. */
function safeJsonExact(text) {
  if (typeof text !== "string" || text.length > MAX_JSON_CHARS) return undefined;
  try {
    return JSON.parse(quoteLongIntegers(text));
  } catch {
    return undefined;
  }
}

/**
 * Puts JSON integer literals of 16+ digits (outside strings) in quotes. ComfyUI seeds go up to
 * 2^64 - 1, beyond the 2^53 a JS number holds exactly. Only used for reading values.
 */
function quoteLongIntegers(text) {
  if (!/\d{16}/.test(text)) return text;
  let out = "";
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      // Skip the whole string literal.
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++;
      continue;
    }
    if (c < "0" || c > "9") continue;
    let j = i;
    while (j < text.length && text[j] >= "0" && text[j] <= "9") j++;
    const start = text[i - 1] === "-" ? i - 1 : i;
    if (j - i >= 16 && !/[.eE+\-\d]/.test(text[start - 1] ?? "") && !/[.eE]/.test(text[j] ?? "")) {
      out += `${text.slice(from, start)}"${text.slice(start, j)}"`;
      from = j;
    }
    i = j - 1;
  }
  return out + text.slice(from);
}

/** Adds a string, number or boolean value; other and empty values are skipped. */
function addSetting(settings, label, value) {
  if (settings.length >= MAX_SETTINGS || !["string", "number", "boolean"].includes(typeof value)) return;
  const text = String(value).trim();
  if (text) settings.push({ label, value: text });
}

const nonBlank = (value) => (typeof value === "string" && value.trim() ? value : null);

// ---------- ComfyUI ----------

const COMFY_SAMPLER_SETTINGS = [
  ["seed", "Seed"], ["noise_seed", "Seed"], ["steps", "Steps"], ["cfg", "CFG"], ["sampler_name", "Sampler"],
  ["scheduler", "Scheduler"], ["denoise", "Denoise"],
];
const COMFY_MODEL_INPUTS = [["ckpt_name", "Checkpoint"], ["unet_name", "Diffusion model"], ["lora_name", "LoRA"], ["vae_name", "VAE"]];

/** The node a sampler input links to, if that node holds a literal "text" input. */
function comfyLinkedText(graph, link) {
  if (!Array.isArray(link) || !["string", "number"].includes(typeof link[0])) return null;
  const id = String(link[0]);
  const text = Object.hasOwn(graph, id) ? graph[id]?.inputs?.text : null;
  return typeof text === "string" ? { id, text } : null;
}

/**
 * Reads the API graph `{ "<id>": { class_type, inputs } }` into `info`. The prompts are the text nodes
 * wired directly to a node's `positive` / `negative` inputs; other literal `text` inputs go to `otherTexts`.
 */
function readComfyPrompt(graph, info) {
  if (!isRecord(graph)) return false;
  const nodes = Object.entries(graph).filter(([, node]) => isRecord(node) && typeof node.class_type === "string");
  if (nodes.length === 0) return false;
  info.promptNodes = nodes.length;
  nodes.sort(([a], [b]) => (Number(a) || 0) - (Number(b) || 0));
  const used = new Set();
  for (const [, { inputs }] of nodes) {
    if (!isRecord(inputs) || !("positive" in inputs || "negative" in inputs)) continue;
    const positive = comfyLinkedText(graph, inputs.positive);
    const negative = comfyLinkedText(graph, inputs.negative);
    if (positive) used.add(positive.id);
    if (negative) used.add(negative.id);
    info.prompt ??= nonBlank(positive?.text);
    info.negativePrompt ??= nonBlank(negative?.text);
    if (info.settings.length > 0) continue;
    for (const [key, label] of COMFY_SAMPLER_SETTINGS) {
      if (!info.settings.some((setting) => setting.label === label)) addSetting(info.settings, label, inputs[key]);
    }
  }
  for (const [id, { inputs }] of nodes) {
    if (!isRecord(inputs)) continue;
    for (const [key, label] of COMFY_MODEL_INPUTS) addSetting(info.settings, label, inputs[key]);
    if (!used.has(id) && nonBlank(inputs.text) && info.otherTexts.length < MAX_OTHER_TEXTS) info.otherTexts.push(inputs.text);
  }
  return true;
}

const isWorkflow = (json) => isRecord(json) && Array.isArray(json.nodes);

/** Texts from the CLIPTextEncode nodes of a UI workflow, used when there is no readable API graph. */
function comfyWorkflowTexts(workflow) {
  const texts = [];
  for (const node of workflow.nodes) {
    if (texts.length >= MAX_OTHER_TEXTS) break;
    if (!isRecord(node) || !Array.isArray(node.widgets_values) || !/CLIPTextEncode/.test(String(node.type))) continue;
    const text = node.widgets_values.find(nonBlank);
    if (text) texts.push(text);
  }
  return texts;
}

function readComfy(texts, warnings) {
  if (!texts.has("prompt") && !texts.has("workflow")) return null;
  const info = { source: "", prompt: null, negativePrompt: null, otherTexts: [], settings: [], promptNodes: null, workflowNodes: null, workflowJson: null };
  const promptText = texts.get("prompt");
  const workflowText = texts.get("workflow");
  const promptRead = readComfyPrompt(safeJsonExact(promptText), info);
  const workflow = safeJson(workflowText);
  if (isWorkflow(workflow)) {
    info.workflowNodes = workflow.nodes.length;
    info.workflowJson = workflowText;
    if (!promptRead) info.otherTexts = comfyWorkflowTexts(workflow);
  }
  for (const [keyword, text, read] of [["prompt", promptText, promptRead], ["workflow", workflowText, info.workflowJson !== null]]) {
    if (!read && text?.trimStart().startsWith("{")) warnings.push(`The ComfyUI "${keyword}" JSON could not be read: it is damaged or larger than ${MAX_JSON_CHARS} characters.`);
  }
  if (!promptRead && info.workflowJson === null) return null;
  info.source = [promptRead && 'PNG text "prompt"', info.workflowJson !== null && 'PNG text "workflow"'].filter(Boolean).join(" and ");
  return info;
}

// ---------- NovelAI ----------

function readNovelAi(texts) {
  if (texts.get("Software")?.trim() !== "NovelAI") return null;
  const json = safeJsonExact(texts.get("Comment"));
  const comment = isRecord(json) ? json : {};
  const settings = [];
  addSetting(settings, "Source", texts.get("Source"));
  for (const [key, label] of [["steps", "Steps"], ["sampler", "Sampler"], ["scale", "Scale"], ["seed", "Seed"], ["width", "Width"], ["height", "Height"]]) {
    addSetting(settings, label, comment[key]);
  }
  return {
    source: 'PNG text "Software", "Description" and "Comment"',
    prompt: nonBlank(texts.get("Description")) ?? nonBlank(comment.prompt),
    negativePrompt: nonBlank(comment.uc),
    settings,
  };
}

// ---------- public API ----------

/** "jpeg", "png" or "webp" from the file signature, or null. */
export function detectFormat(input) {
  try {
    const bytes = toBytes(input);
    return bytes && formatOf(bytes);
  } catch {
    return null;
  }
}

/** Reads the AI generation data and provenance labels of an image, or null if it is not a PNG, JPEG or WebP. */
export function readAiMetadata(input) {
  try {
    const bytes = toBytes(input);
    const format = bytes && formatOf(bytes);
    return format ? readImage(bytes, format) : null;
  } catch {
    return null;
  }
}

function readImage(bytes, format) {
  const { parts, complete } = parseContainer(bytes, format);
  const warnings = [];
  if (!complete) warnings.push("The file looks incomplete or damaged, so some metadata may be missing.");
  const sourceTypes = new Set();
  const claimGenerators = [];
  let hasC2pa = false;
  let exif = null;
  /** First text per PNG keyword; null when it could not be decoded. */
  const texts = new Map();

  for (const { kind, type, data } of parts) {
    if (kind === "exif") exif ??= readExif(data);
    else if (kind === "xmp") {
      const xmp = format === "png" ? pngText({ type, data }).text : data.length > MAX_TEXT_BYTES ? null : utf8(data);
      if (xmp === null) warnings.push("The XMP data is compressed, damaged or too large, so it was not read.");
      else collectSourceTypes(xmp, sourceTypes);
    } else if (kind === "c2pa") {
      // JPEG APP11 can also carry other JUMBF data.
      if (format === "jpeg" && indexOfAscii(data, "c2pa") < 0) continue;
      hasC2pa = true;
      const payload = data.subarray(0, MAX_TEXT_BYTES);
      collectSourceTypes(latin1(payload), sourceTypes);
      collectClaimGenerators(payload, claimGenerators);
    } else if (kind === "text") {
      const { keyword, text } = pngText({ type, data });
      if (text && /^Raw profile type (exif|APP1)$/i.test(keyword)) {
        const profile = rawProfileBytes(text);
        if (profile) exif ??= readExif(profile);
        continue;
      }
      if (text) collectSourceTypes(text, sourceTypes);
      if (!texts.has(keyword)) texts.set(keyword, text);
      if (text === null && ["parameters", "prompt", "workflow", "Comment"].includes(keyword)) {
        warnings.push(`The PNG text "${keyword}" is compressed, damaged or too large, so it was not read.`);
      }
    }
  }

  let a1111 = null;
  if (texts.get("parameters")) a1111 = readA1111(texts.get("parameters"), 'PNG text "parameters"');
  if (!a1111 && exif?.userComment) a1111 = readA1111(exif.userComment, "EXIF UserComment");
  const comfy = readComfy(texts, warnings);
  const novelai = readNovelAi(texts);

  const main = [a1111, comfy, novelai].find((info) => info?.prompt) ?? a1111 ?? comfy ?? novelai;
  const digitalSourceTypes = [...sourceTypes];
  return {
    format,
    generators: [a1111 && "AUTOMATIC1111 / Forge", comfy && "ComfyUI", novelai && "NovelAI"].filter(Boolean),
    prompt: main?.prompt ?? null,
    negativePrompt: main?.negativePrompt ?? null,
    settings: main ? main.settings.map((setting) => ({ ...setting })) : [],
    a1111,
    comfy,
    novelai,
    digitalSourceTypes,
    aiDigitalSourceType: digitalSourceTypes.find((code) => AI_SOURCE_TYPES.includes(code)) ?? null,
    c2pa: hasC2pa ? { claimGenerators } : null,
    warnings,
  };
}

/** The embedded ComfyUI workflow exactly as stored, or null if there is none or it is not valid workflow JSON. */
export function extractComfyWorkflow(input) {
  return readAiMetadata(input)?.comfy?.workflowJson ?? null;
}

/**
 * A copy of the image without its metadata, or null if the input is not a complete PNG, JPEG or WebP.
 * The compressed image data is copied byte for byte.
 */
export function stripAiMetadata(input, options) {
  try {
    const { removeContentCredentials = false, removeIcc = false, keepOrientation = true } = options ?? {};
    const bytes = toBytes(input);
    const format = bytes && formatOf(bytes);
    if (!format) return null;
    const container = parseContainer(bytes, format);
    if (!container.complete) return null;

    let orientation = null;
    if (keepOrientation) {
      for (const { kind, data } of container.parts) if (kind === "exif") orientation ??= readExif(data)?.orientation ?? null;
    }
    // Written once, where the first EXIF block was. Orientation 1 is the default and needs no tag.
    let orientationBlock = orientation >= 2 && orientation <= 8 ? orientationExif(orientation, format) : null;

    const out = [];
    const keptKinds = new Set();
    let vp8x = -1;
    for (const { start, end, kind, type } of container.parts) {
      const keep = kind === null || (kind === "icc" && !removeIcc) || (kind === "c2pa" && !removeContentCredentials);
      if (keep) {
        if (type === "VP8X") vp8x = out.length;
        keptKinds.add(kind);
        out.push(bytes.subarray(start, end));
      } else if (kind === "exif" && orientationBlock) {
        keptKinds.add("exif");
        out.push(orientationBlock);
        orientationBlock = null;
      }
    }

    if (format === "png") return concat([bytes.subarray(0, 8), ...out]);
    if (format === "jpeg") return concat([bytes.subarray(0, 2), ...out, bytes.subarray(container.imageStart, container.imageEnd)]);
    if (vp8x >= 0 && out[vp8x].length > 8) {
      // VP8X flags: 0x20 ICC, 0x08 EXIF, 0x04 XMP.
      const header = Uint8Array.from(out[vp8x]);
      header[8] = (header[8] & ~0x2c) | (keptKinds.has("icc") ? 0x20 : 0) | (keptKinds.has("exif") ? 0x08 : 0);
      out[vp8x] = header;
    }
    const size = out.reduce((sum, part) => sum + part.length, 4);
    return concat([[0x52, 0x49, 0x46, 0x46, ...le32(size), 0x57, 0x45, 0x42, 0x50], ...out]);
  } catch {
    return null;
  }
}

/** A minimal EXIF block that holds only the orientation, in the format's own container. */
function orientationExif(orientation, format) {
  const tiff = [0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0];
  if (format === "jpeg") return Uint8Array.from([0xff, 0xe1, 0, tiff.length + 8, 0x45, 0x78, 0x69, 0x66, 0, 0, ...tiff]);
  if (format === "webp") return Uint8Array.from([0x45, 0x58, 0x49, 0x46, ...le32(tiff.length), ...tiff]);
  const typeAndData = [0x65, 0x58, 0x49, 0x66, ...tiff];
  return Uint8Array.from([...be32(tiff.length), ...typeAndData, ...be32(crc32(typeAndData))]);
}
