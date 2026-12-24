import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { inflateSync } from "node:zlib";
import { MAX_JSON_CHARS, detectFormat, extractComfyWorkflow, parseA1111Parameters, readAiMetadata, stripAiMetadata } from "../index.js";
import {
  ICC_SEGMENT, JFIF, SCAN, VP8, be32, c2paSegment, cat, cbor, chunk, exifSegment, iTXt, jpeg, jpegMarkers, latin1, png, pngChunks,
  segment, tEXt, tiff, unicodeComment, vp8x, webp, webpChunk, webpInfo, xmpSegment, zTXt,
} from "./build.js";

const asObject = (settings) => Object.fromEntries(settings.map(({ label, value }) => [label, value]));
const has = (bytes, text) => Buffer.from(bytes).includes(text, 0, "latin1");
const types = (bytes) => pngChunks(bytes).map(({ type }) => type);
const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

// AUTOMATIC1111 infotext, in the layout of modules/processing.py create_infotext().
const PROMPT = "a red fox in a misty forest, (golden hour:1.2),\nhighly detailed, <lora:foxstyle:0.8>";
const NEGATIVE = "blurry, lowres, watermark";
const SETTINGS = 'Steps: 28, Sampler: DPM++ 2M, Schedule type: Karras, CFG scale: 6.5, Seed: 1234567890, Size: 832x1216, Model hash: 31e35c80fc, Model: sd_xl_base_1.0, Lora hashes: "foxstyle: 0a1b2c3d4e5f", Version: v1.10.1';
const INFOTEXT = `${PROMPT}\nNegative prompt: ${NEGATIVE}\n${SETTINGS}`;
const SHORT_SETTINGS = "Steps: 20, Sampler: Euler a, CFG scale: 7, Seed: 5, Size: 512x512";

// ComfyUI SaveImage uses Python json.dumps, which writes ", " and ": " separators.
const COMFY_PROMPT = '{"3": {"inputs": {"seed": 8566257, "steps": 20, "cfg": 8.0, "sampler_name": "euler", "scheduler": "normal", "denoise": 1.0, "model": ["4", 0], "positive": ["6", 0], "negative": ["7", 0], "latent_image": ["5", 0]}, "class_type": "KSampler"}, "4": {"inputs": {"ckpt_name": "v1-5-pruned-emaonly.safetensors"}, "class_type": "CheckpointLoaderSimple"}, "5": {"inputs": {"width": 512, "height": 512, "batch_size": 1}, "class_type": "EmptyLatentImage"}, "6": {"inputs": {"text": "masterpiece  best quality girl\\n", "clip": ["4", 1]}, "class_type": "CLIPTextEncode"}, "7": {"inputs": {"text": "bad hands", "clip": ["4", 1]}, "class_type": "CLIPTextEncode"}}';
const COMFY_WORKFLOW = '{"last_node_id": 7, "nodes": [{"id": 6, "type": "CLIPTextEncode", "size": [422.8, 164.3], "widgets_values": ["masterpiece  best quality girl\\n"]}, {"id": 7, "type": "CLIPTextEncode", "widgets_values": ["bad hands"]}], "links": [], "extra": {"ds": {"scale": 1.0}}, "version": 0.4}';
const COMFY_PNG = png(tEXt("prompt", COMFY_PROMPT), tEXt("workflow", COMFY_WORKFLOW));

const AI_XMP = '<x:xmpmeta><rdf:Description Iptc4xmpExt:DigitalSourceType="http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia"/></x:xmpmeta>';
const CLAIM = cat([0xa2], cbor("claim_generator"), cbor("make_test_images/0.33.1 c2pa-rs/0.33.1"), cbor("claim_generator_info"), [0x81, 0xbf], cbor("name"), cbor("Adobe Firefly"), [0xff]);
const ORIENTED = tiff({ orientation: 6, comment: unicodeComment(INFOTEXT) });
const FULL_JPEG = jpeg(JFIF, exifSegment(ORIENTED), xmpSegment(AI_XMP), ICC_SEGMENT, c2paSegment(CLAIM), segment(0xfe, latin1("secret comment")));
const FULL_PNG = png(chunk("pHYs", [0, 0, 0x0b, 0x13, 0, 0, 0x0b, 0x13, 1]), chunk("iCCP", latin1("icc\0\0data")), tEXt("parameters", INFOTEXT), iTXt("XML:com.adobe.xmp", AI_XMP), chunk("eXIf", ORIENTED), chunk("caBX", cat(be32(16), "jumb", be32(8), "c2pa", CLAIM)), chunk("tIME", [7, 0xea, 5, 1, 10, 20, 30]));
const FULL_WEBP = webp(vp8x(0x20 | 0x10 | 0x08 | 0x04), webpChunk("ICCP", [1, 2, 3]), VP8, webpChunk("EXIF", ORIENTED), webpChunk("XMP ", latin1(AI_XMP)));

describe("AUTOMATIC1111 / Forge", () => {
  test("parses prompt, negative prompt and settings", () => {
    const parsed = parseA1111Parameters(INFOTEXT);
    assert.equal(parsed.prompt, PROMPT);
    assert.equal(parsed.negativePrompt, NEGATIVE);
    assert.deepEqual(asObject(parsed.settings), {
      "Steps": "28", "Sampler": "DPM++ 2M", "Schedule type": "Karras", "CFG scale": "6.5", "Seed": "1234567890", "Size": "832x1216",
      "Model hash": "31e35c80fc", "Model": "sd_xl_base_1.0", "Lora hashes": "foxstyle: 0a1b2c3d4e5f", "Version": "v1.10.1",
    });
  });

  test("handles a missing negative prompt and keeps the lines as written in rawPrompt", () => {
    const parsed = parseA1111Parameters(`  first line  \nsecond\n${SHORT_SETTINGS}`);
    assert.equal(parsed.prompt, "first line\nsecond");
    assert.equal(parsed.rawPrompt, "first line  \nsecond");
    assert.equal(parsed.negativePrompt, "");
    assert.equal(parseA1111Parameters(`a\nNegative prompt:   bad\n${SHORT_SETTINGS}`).rawNegativePrompt, "bad");
  });

  test("reads the PNG parameters chunk and keeps the exact infotext", () => {
    const meta = readAiMetadata(png(tEXt("parameters", INFOTEXT)));
    assert.deepEqual(meta.generators, ["AUTOMATIC1111 / Forge"]);
    assert.equal(meta.prompt, PROMPT);
    assert.equal(meta.negativePrompt, NEGATIVE);
    assert.equal(meta.a1111.infotext, INFOTEXT);
    assert.equal(meta.a1111.source, 'PNG text "parameters"');
    assert.deepEqual(meta.settings, meta.a1111.settings);
    assert.deepEqual([meta.comfy, meta.novelai, meta.c2pa, meta.warnings], [null, null, null, []]);
  });

  test("reads non-latin-1 parameters from an uncompressed iTXt chunk", () => {
    assert.equal(readAiMetadata(png(iTXt("parameters", `猫の絵\n${SHORT_SETTINGS}`))).prompt, "猫の絵");
  });

  test("reads the EXIF UserComment in JPEG and WebP, in both byte orders", () => {
    for (const big of [true, false]) {
      const exif = tiff({ comment: unicodeComment(INFOTEXT, big), little: !big });
      for (const file of [jpeg(JFIF, exifSegment(exif)), webp(vp8x(8), VP8, webpChunk("EXIF", exif))]) {
        const meta = readAiMetadata(file);
        assert.equal(meta.a1111.source, "EXIF UserComment");
        assert.equal(meta.a1111.infotext, INFOTEXT);
      }
    }
  });

  test("detects the UserComment byte order when a long prompt has no ASCII at the start", () => {
    for (const start of ["猫の絵", "一"]) {
      const text = `${start.repeat(300)}\n${SHORT_SETTINGS}`;
      for (const big of [true, false]) assert.equal(readAiMetadata(jpeg(exifSegment(tiff({ comment: unicodeComment(text, big) })))).a1111?.infotext, text);
    }
  });

  test("does not take ordinary text for infotext", () => {
    for (const text of ["just a note", "Author: me, Place: here, Mood: good"]) {
      const meta = readAiMetadata(png(tEXt("parameters", text)));
      assert.deepEqual(meta.generators, []);
      assert.equal(meta.prompt, null);
    }
    for (const bad of ["", "just a note", null, undefined, 5, {}]) assert.equal(parseA1111Parameters(bad), null);
  });
});

describe("A1111 settings line", () => {
  const RE_PARAM = /\s*(\w[\w \-/]+):\s*("(?:\\.|[^\\"])+"|[^,]*)(?:,|$)/g;
  /** What the settings should be, using the web UI's regex directly. */
  function expected(line) {
    const pairs = [...line.trim().matchAll(RE_PARAM)];
    if (pairs.length < 3) return null;
    return pairs.map(([, key, raw]) => {
      let value = raw.trim();
      try {
        if (/^".*"$/.test(value)) value = JSON.parse(value);
      } catch { /* kept as written */ }
      return { label: key.trim(), value: value.trim() };
    }).filter(({ value }) => value);
  }
  const actual = (line) => parseA1111Parameters(line)?.settings ?? null;

  test("gives the web UI regex's results on normal and tricky lines", () => {
    for (const line of [
      SETTINGS, SHORT_SETTINGS,
      'Steps: 30, Sampler: DPM++ 2M SDE, Hires upscaler: 4x-UltraSharp, ADetailer prompt: "face, \\"smile\\", eyes", Version: f2.0.1',
      'Steps: 25, Seed: 7, Lora hashes: "a: 1, b: 2", TI hashes: "neg: 3", Template: "x, y"',
      " -Steps: 5, \t/Sampler: Euler, x y: 1, Seed: 3", "a: 1, b:2,c: , : d, e f g:, -h: 9, /i/j: k",
      'unterminated: "quote, Steps: 1, Seed: 2, Size: 1x1', "no settings here at all",
    ]) assert.deepEqual(actual(line), expected(line), line);
  });

  test("gives the web UI regex's results on 20,000 random lines", () => {
    const tokens = [..."aS1_  ::,,-/\"\\\t.é", "ab: ", "x y:", ", Seed: 1", '"q, r"', "Steps: 2,"];
    let seed = 12345;
    const random = (n) => Math.floor(((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31) * n);
    let parsed = 0;
    for (let n = 0; n < 20_000; n++) {
      const line = Array.from({ length: 1 + random(60) }, () => tokens[random(tokens.length)]).join("");
      const want = expected(line);
      if (want) parsed++;
      assert.deepEqual(actual(line), want, JSON.stringify(line));
    }
    assert.ok(parsed > 5000, `only ${parsed} lines had settings`);
  });

  test("parses 2 MB lines in linear time", () => {
    for (const line of ["word ".repeat(400_000), "a - / ".repeat(350_000) + ": x", " ".repeat(2_000_000) + ":", 'ab:"'.repeat(500_000), `${SHORT_SETTINGS}, Note: ${"x".repeat(2_000_000)}`]) {
      const started = performance.now();
      parseA1111Parameters(`prompt\n.${line}`);
      const ms = performance.now() - started;
      assert.ok(ms < 1000, `${ms} ms`);
    }
  });
});

describe("ComfyUI", () => {
  test("reads the API graph and the workflow", () => {
    const meta = readAiMetadata(COMFY_PNG);
    assert.deepEqual(meta.generators, ["ComfyUI"]);
    assert.equal(meta.prompt, "masterpiece  best quality girl\n");
    assert.equal(meta.negativePrompt, "bad hands");
    assert.deepEqual(asObject(meta.settings), { Seed: "8566257", Steps: "20", CFG: "8", Sampler: "euler", Scheduler: "normal", Denoise: "1", Checkpoint: "v1-5-pruned-emaonly.safetensors" });
    assert.equal(meta.comfy.promptNodes, 5);
    assert.equal(meta.comfy.workflowNodes, 2);
    assert.deepEqual(meta.comfy.otherTexts, []);
  });

  test("returns the workflow exactly as stored, not re-serialised", () => {
    assert.equal(extractComfyWorkflow(COMFY_PNG), COMFY_WORKFLOW);
    assert.notEqual(COMFY_WORKFLOW, JSON.stringify(JSON.parse(COMFY_WORKFLOW)));
    for (const file of [png(), png(tEXt("prompt", COMFY_PROMPT)), png(tEXt("workflow", "{not json")), png(tEXt("workflow", "[1, 2]")), null]) assert.equal(extractComfyWorkflow(file), null);
  });

  test("keeps the exact digits of seeds above 2^53", () => {
    const prompt = COMFY_PROMPT.replace("8566257", "18446744073709551615").replace("bad hands", "bad 12345678901234567890 \\\" 1");
    const meta = readAiMetadata(png(tEXt("prompt", prompt)));
    assert.equal(asObject(meta.settings).Seed, "18446744073709551615");
    assert.equal(meta.negativePrompt, 'bad 12345678901234567890 " 1');
  });

  test("falls back to the workflow's CLIPTextEncode texts", () => {
    const meta = readAiMetadata(png(tEXt("workflow", COMFY_WORKFLOW)));
    assert.equal(meta.prompt, null);
    assert.deepEqual(meta.comfy.otherTexts, ["masterpiece  best quality girl\n", "bad hands"]);
  });

  test("lists texts that are not wired directly to a sampler as otherTexts", () => {
    const graph = COMFY_PROMPT.replace('"positive": ["6", 0]', '"positive": ["99", 0]');
    const meta = readAiMetadata(png(tEXt("prompt", graph)));
    assert.equal(meta.prompt, null);
    assert.equal(meta.negativePrompt, "bad hands");
    assert.deepEqual(meta.comfy.otherTexts, ["masterpiece  best quality girl\n"]);
  });

  test("warns about bad JSON and JSON above the size cap", () => {
    const bad = readAiMetadata(png(tEXt("prompt", '{"3": {"inputs": {'), tEXt("workflow", "{not json")));
    assert.equal(bad.comfy, null);
    assert.equal(bad.warnings.length, 2);
    const huge = readAiMetadata(png(tEXt("workflow", `{"nodes": [${"0,".repeat(MAX_JSON_CHARS / 2)}0]}`)));
    assert.equal(huge.comfy, null);
    assert.match(huge.warnings[0], /larger than 2000000 characters/);
  });
});

describe("NovelAI", () => {
  const comment = '{"prompt": "from comment", "steps": 28, "sampler": "k_euler", "scale": 5.0, "seed": 42, "uc": "lowres, bad anatomy", "width": 832, "height": 1216}';

  test("reads Description, Source and the Comment JSON", () => {
    const meta = readAiMetadata(png(tEXt("Title", "AI generated image"), tEXt("Description", "1girl, solo"), tEXt("Software", "NovelAI"), tEXt("Source", "NovelAI Diffusion V4"), tEXt("Comment", comment)));
    assert.deepEqual(meta.generators, ["NovelAI"]);
    assert.equal(meta.prompt, "1girl, solo");
    assert.equal(meta.negativePrompt, "lowres, bad anatomy");
    assert.deepEqual(asObject(meta.novelai.settings), { Source: "NovelAI Diffusion V4", Steps: "28", Sampler: "k_euler", Scale: "5", Seed: "42", Width: "832", Height: "1216" });
  });

  test("uses the Comment prompt without a Description, and survives a bad Comment", () => {
    assert.equal(readAiMetadata(png(tEXt("Software", "NovelAI"), tEXt("Comment", comment))).prompt, "from comment");
    assert.deepEqual(readAiMetadata(png(tEXt("Software", "NovelAI"), tEXt("Comment", "{bad"))).novelai.settings, []);
  });

  test("needs Software to be NovelAI", () => {
    assert.deepEqual(readAiMetadata(png(tEXt("Software", "GIMP"), tEXt("Description", "x"), tEXt("Comment", comment))).generators, []);
  });
});

describe("IPTC digital source type and C2PA", () => {
  test("finds the AI source type in XMP in every format", () => {
    for (const file of [FULL_JPEG, FULL_PNG, FULL_WEBP]) {
      const meta = readAiMetadata(file);
      assert.deepEqual(meta.digitalSourceTypes, ["trainedAlgorithmicMedia"]);
      assert.equal(meta.aiDigitalSourceType, "trainedAlgorithmicMedia");
    }
  });

  test("reads the element and rdf:resource forms, and reports non-AI types as not AI", () => {
    const element = "<Iptc4xmpExt:DigitalSourceType>http://cv.iptc.org/newscodes/digitalsourcetype/compositeWithTrainedAlgorithmicMedia</Iptc4xmpExt:DigitalSourceType>";
    assert.equal(readAiMetadata(jpeg(xmpSegment(element))).aiDigitalSourceType, "compositeWithTrainedAlgorithmicMedia");
    const capture = readAiMetadata(jpeg(xmpSegment('<x:DigitalSourceType rdf:resource="http://cv.iptc.org/newscodes/digitalsourcetype/digitalCapture"/>')));
    assert.deepEqual(capture.digitalSourceTypes, ["digitalCapture"]);
    assert.equal(capture.aiDigitalSourceType, null);
  });

  test("reads C2PA claim generator names in JPEG, PNG and WebP", () => {
    const names = ["make_test_images/0.33.1 c2pa-rs/0.33.1", "Adobe Firefly"];
    for (const file of [FULL_JPEG, FULL_PNG, webp(vp8x(0), VP8, webpChunk("C2PA", CLAIM))]) assert.deepEqual(readAiMetadata(file).c2pa, { claimGenerators: names });
    const repeat = cat(cbor("claim_generator"), cbor("Firefly/1.0"), cbor("claim_generator_info"), [0xbf], cbor("name"), cbor("Firefly"), [0xff]);
    assert.deepEqual(readAiMetadata(jpeg(c2paSegment(repeat))).c2pa.claimGenerators, ["Firefly/1.0"]);
  });

  test("does not report other APP11 data as C2PA", () => {
    assert.equal(readAiMetadata(jpeg(segment(0xeb, latin1("JP something else")))).c2pa, null);
  });
});

describe("stripAiMetadata", () => {
  const scan = (bytes) => Buffer.from(bytes).subarray(-SCAN.length);

  test("PNG: drops text, XMP, EXIF and time; keeps image, ICC and Content Credentials", () => {
    const clean = stripAiMetadata(FULL_PNG);
    assert.deepEqual(types(clean), ["IHDR", "pHYs", "iCCP", "eXIf", "caBX", "IDAT", "IEND"]);
    assert.ok(pngChunks(clean).every(({ crcOk }) => crcOk));
    assert.ok(!has(clean, "Negative prompt") && !has(clean, "UNICODE"));
    const idat = (bytes) => pngChunks(bytes).find(({ type }) => type === "IDAT").data;
    assert.deepEqual(idat(clean), idat(FULL_PNG));
    assert.equal(inflateSync(idat(clean)).length, 14);
    const after = readAiMetadata(clean);
    assert.deepEqual([after.generators, after.digitalSourceTypes, after.warnings], [[], [], []]);
    assert.ok(after.c2pa);
  });

  test("PNG: removes zTXt, unknown ancillary chunks and trailing data, keeps APNG chunks", () => {
    const file = cat(png(zTXt("parameters", INFOTEXT), chunk("prVt", [1]), chunk("acTL", new Array(8).fill(0))), "trailing");
    assert.deepEqual(types(stripAiMetadata(file)), ["IHDR", "acTL", "IDAT", "IEND"]);
    assert.ok(!has(stripAiMetadata(file), "trailing"));
  });

  test("JPEG: drops EXIF, XMP, IPTC, comments and trailing data; the scan is byte-identical", () => {
    const file = cat(FULL_JPEG, "trailing");
    const clean = stripAiMetadata(file);
    assert.deepEqual(jpegMarkers(clean), [0xe0, 0xe1, 0xe2, 0xeb, 0xdb, 0xc0]);
    assert.deepEqual(scan(clean), Buffer.from(SCAN));
    assert.ok(!has(clean, "secret") && !has(clean, "UNICODE") && !has(clean, "xmpmeta") && !has(clean, "trailing"));
    assert.deepEqual(jpegMarkers(stripAiMetadata(jpeg(JFIF, segment(0xed, latin1("Photoshop 3.0\0")), segment(0xec, latin1("Ducky")), segment(0xee, latin1("Adobe"))))), [0xe0, 0xee, 0xdb, 0xc0]);
  });

  test("WebP: drops EXIF and XMP and fixes the VP8X flags and RIFF size", () => {
    const clean = stripAiMetadata(FULL_WEBP, { keepOrientation: false });
    const info = webpInfo(clean);
    assert.deepEqual(info.fourccs, ["VP8X", "ICCP", "VP8 "]);
    assert.equal(info.flags, 0x20 | 0x10);
    assert.equal(info.riffSize, clean.length - 8);
    assert.equal(info.end, clean.length);
    const oriented = webpInfo(stripAiMetadata(FULL_WEBP));
    assert.deepEqual(oriented.fourccs, ["VP8X", "ICCP", "VP8 ", "EXIF"]);
    assert.equal(oriented.flags, 0x20 | 0x10 | 0x08);
  });

  test("removes Content Credentials and ICC only when asked", () => {
    const options = { removeContentCredentials: true, removeIcc: true, keepOrientation: false };
    assert.deepEqual(types(stripAiMetadata(FULL_PNG, options)), ["IHDR", "pHYs", "IDAT", "IEND"]);
    assert.deepEqual(jpegMarkers(stripAiMetadata(FULL_JPEG, options)), [0xe0, 0xdb, 0xc0]);
    assert.deepEqual(webpInfo(stripAiMetadata(FULL_WEBP, options)).fourccs, ["VP8X", "VP8 "]);
    assert.equal(readAiMetadata(stripAiMetadata(FULL_JPEG, { removeContentCredentials: true })).c2pa, null);
  });

  test("keeps only the orientation, and writes none for orientation 1", () => {
    const eXIf = pngChunks(stripAiMetadata(FULL_PNG)).find(({ type }) => type === "eXIf");
    assert.deepEqual([...eXIf.data], [...tiff({ orientation: 6 })]);
    assert.deepEqual(jpegMarkers(stripAiMetadata(jpeg(JFIF, exifSegment(tiff({ orientation: 1 }))))), [0xe0, 0xdb, 0xc0]);
    const once = stripAiMetadata(jpeg(exifSegment(ORIENTED), exifSegment(ORIENTED)));
    assert.deepEqual(jpegMarkers(once), [0xe1, 0xdb, 0xc0]);
  });

  test("returns an equal copy when there is nothing to remove, and never changes the input", () => {
    for (const file of [png(), jpeg(JFIF), webp(VP8)]) {
      const clean = stripAiMetadata(file);
      assert.deepEqual(clean, file);
      assert.notEqual(clean.buffer, file.buffer);
    }
    for (const file of [FULL_PNG, FULL_JPEG, FULL_WEBP]) {
      const before = Buffer.from(file);
      const once = stripAiMetadata(file);
      assert.ok(before.equals(file));
      assert.deepEqual(stripAiMetadata(once), once);
    }
  });
});

describe("robustness", () => {
  const all = (input) => [detectFormat, readAiMetadata, extractComfyWorkflow, stripAiMetadata].map((fn) => fn(input));

  test("detects formats and accepts Uint8Array, Buffer, ArrayBuffer and DataView", () => {
    assert.deepEqual([FULL_JPEG, FULL_PNG, FULL_WEBP].map(detectFormat), ["jpeg", "png", "webp"]);
    const exact = COMFY_PNG.slice();
    const offset = Buffer.concat([Buffer.alloc(7), COMFY_PNG]).subarray(7);
    for (const input of [exact, offset, exact.buffer, new DataView(exact.buffer)]) {
      assert.equal(extractComfyWorkflow(input), COMFY_WORKFLOW);
      assert.deepEqual(types(stripAiMetadata(input)), ["IHDR", "IDAT", "IEND"]);
    }
  });

  test("returns null for input that is not image bytes", () => {
    const hostile = new Proxy({}, { get() { throw new Error("no"); } });
    for (const input of [undefined, null, 0, "PNG", [], {}, () => {}, Symbol("x"), hostile, new Uint8Array(), new ArrayBuffer(0), Uint8Array.of(1, 2, 3), new SharedArrayBuffer(8)]) {
      assert.deepEqual(all(input), [null, null, null, null]);
    }
    assert.equal(stripAiMetadata(FULL_PNG, hostile), null);
    assert.ok(stripAiMetadata(FULL_PNG, null));
  });

  test("every truncation is handled, and no incomplete file is stripped", () => {
    for (const file of [FULL_JPEG, FULL_PNG, FULL_WEBP, COMFY_PNG]) {
      for (let cut = 0; cut < file.length; cut++) {
        const [format, meta, , clean] = all(file.subarray(0, cut));
        assert.equal(meta === null, format === null);
        if (meta) assert.equal(meta.warnings.length > 0, true, `cut at ${cut}`);
        assert.equal(clean, null, `cut at ${cut}`);
      }
    }
  });

  test("single corrupted bytes never throw", () => {
    for (const file of [FULL_JPEG, FULL_PNG, FULL_WEBP]) {
      for (let i = 0; i < file.length; i++) {
        const copy = file.slice();
        copy[i] ^= 0xff;
        assert.doesNotThrow(() => all(copy));
      }
    }
  });

  test("looping EXIF pointers, bogus lengths and garbage finish quickly", () => {
    const loop = cat("MM", [0, 42], be32(8), [0, 1, 0x87, 0x69, 0, 4], be32(1), be32(8), be32(8));
    const files = [
      jpeg(exifSegment(loop)),
      cat([0xff, 0xd8, 0xff, 0xe1, 0xff, 0xff], new Array(20).fill(0xff)),
      cat([0xff, 0xd8, 0xff], Array.from({ length: 50_000 }, (_, i) => (i * 7919) % 256)),
      png(iTXt("XML:com.adobe.xmp", `<xmp:CreatorTool>${" ".repeat(500_000)}`)),
      png(iTXt("XML:com.adobe.xmp", "DigitalSourceType = ".repeat(50_000))),
      png(chunk("caBX", latin1("tclaim_generator_info".repeat(20_000)))),
    ];
    for (const file of files) {
      const started = performance.now();
      all(file);
      const ms = performance.now() - started;
      assert.ok(ms < 1000, `${ms} ms`);
    }
  });

  test("warns about compressed text instead of inflating it", () => {
    const meta = readAiMetadata(png(zTXt("parameters", INFOTEXT)));
    assert.deepEqual(meta.generators, []);
    assert.match(meta.warnings[0], /"parameters" is compressed/);
  });
});

// The JSON fixtures are the exact text chunks of a real ComfyUI file; see fixtures/README.md.
describe("real ComfyUI data", () => {
  const promptJson = fixture("hidream_full_example.prompt.json");
  const workflowJson = fixture("hidream_full_example.workflow.json");
  const URL_REAL = "https://raw.githubusercontent.com/comfyanonymous/ComfyUI_examples/master/hidream/hidream_full_example.png";
  const SHA256 = "e8db2c11b83f0698ff0afcae9fbb802fa038ec228ba4ee84b7f25cbacc673321";

  function check(file) {
    const meta = readAiMetadata(file);
    assert.deepEqual(meta.generators, ["ComfyUI"]);
    assert.match(meta.prompt, /^anime girl with massive fennec ears/);
    assert.equal(meta.negativePrompt, "blurry");
    assert.equal(asObject(meta.settings).Seed, "221267224284097");
    assert.equal(meta.comfy.workflowNodes, 12);
    assert.equal(meta.comfy.promptNodes, 10);
    assert.deepEqual(meta.warnings, []);
    assert.equal(extractComfyWorkflow(file), workflowJson);

    const clean = stripAiMetadata(file);
    const before = pngChunks(file);
    const after = pngChunks(clean);
    assert.deepEqual(after.map(({ data }) => data), before.filter(({ type }) => type !== "tEXt").map(({ data }) => data));
    assert.ok(after.every(({ crcOk }) => crcOk));
    const text = before.filter(({ type }) => type === "tEXt");
    assert.equal(text.length, 2);
    assert.equal(file.length - clean.length, text.reduce((sum, { size }) => sum + size, 0));
    assert.deepEqual(readAiMetadata(clean).generators, []);
  }

  test("the stored prompt and workflow, in a small PNG", () => check(png(tEXt("prompt", promptJson), tEXt("workflow", workflowJson))));

  const source = process.env.REAL_IMAGE;
  test("the original file", { skip: !source && "set REAL_IMAGE=download, or to the path of the file" }, async () => {
    const file = source === "download" ? new Uint8Array(await (await fetch(URL_REAL)).arrayBuffer()) : readFileSync(source);
    assert.equal(createHash("sha256").update(file).digest("hex"), SHA256);
    check(file);
  });
});
