# ai-image-metadata

Read the prompts, settings and workflows that AI image tools save inside PNG, JPEG and WebP files, and make a copy of the image without them.

- Reads AUTOMATIC1111, Forge, ComfyUI and NovelAI generation data.
- Finds IPTC "made with AI" labels (`trainedAlgorithmicMedia`) and C2PA data (Content Credentials).
- Strips metadata losslessly: the compressed image data is copied byte for byte, never re-encoded.
- No dependencies, no build step, TypeScript types included. Works in browsers and Node 18+.

> Live tools: [AI Metadata Remover](https://savemingo.com/ai-metadata-remover) and [Stable Diffusion Metadata Viewer](https://savemingo.com/stable-diffusion-metadata-viewer).

## Install

```bash
npm install ai-image-metadata
```

## What it reads

| Data | PNG | JPEG | WebP |
|---|---|---|---|
| AUTOMATIC1111 / Forge | text `parameters` | EXIF UserComment | EXIF UserComment |
| ComfyUI | text `prompt` and `workflow` | no | no |
| NovelAI | text `Software`, `Description`, `Source`, `Comment` | no | no |
| IPTC digital source type | XMP, text, C2PA | XMP, C2PA | XMP, C2PA |
| C2PA claim generator names | `caBX` chunk | APP11 | `C2PA` chunk |

Other tools are read only if they write one of these layouts.

## Usage

This uses [an example image from the ComfyUI_examples repository](https://github.com/comfyanonymous/ComfyUI_examples/tree/master/hidream):

```js
import { readFile, writeFile } from "node:fs/promises";
import { readAiMetadata, extractComfyWorkflow, stripAiMetadata } from "ai-image-metadata";

const bytes = await readFile("hidream_full_example.png");
const meta = readAiMetadata(bytes);

meta.generators;            // ["ComfyUI"]
meta.prompt.slice(0, 39);   // "anime girl with massive fennec ears and"
meta.negativePrompt;        // "blurry"
meta.settings[0];           // { label: "Seed", value: "221267224284097" }
meta.comfy.workflowNodes;   // 12
meta.aiDigitalSourceType;   // null
meta.c2pa;                  // null

// The workflow exactly as stored, ready to load into ComfyUI
await writeFile("workflow.json", extractComfyWorkflow(bytes));

const clean = stripAiMetadata(bytes);
bytes.length - clean.length;        // 7773
readAiMetadata(clean).generators;   // []
await writeFile("clean.png", clean);
```

AUTOMATIC1111 / Forge text can also be parsed on its own:

```js
import { parseA1111Parameters } from "ai-image-metadata";

parseA1111Parameters(`a red fox in a misty forest
Negative prompt: blurry
Steps: 28, Sampler: DPM++ 2M, CFG scale: 6.5, Seed: 1234567890, Size: 832x1216`);
// {
//   prompt: "a red fox in a misty forest",
//   negativePrompt: "blurry",
//   rawPrompt: "a red fox in a misty forest",
//   rawNegativePrompt: "blurry",
//   settings: [
//     { label: "Steps", value: "28" },
//     { label: "Sampler", value: "DPM++ 2M" },
//     { label: "CFG scale", value: "6.5" },
//     { label: "Seed", value: "1234567890" },
//     { label: "Size", value: "832x1216" }
//   ]
// }
```

### In the browser

The file stays on the user's device; the package makes no network requests.

```html
<input type="file" id="file" accept="image/png,image/jpeg,image/webp">
<pre id="prompt"></pre>
<a id="download" hidden>Download a clean copy</a>

<script type="module">
  import { readAiMetadata, stripAiMetadata } from "./node_modules/ai-image-metadata/index.js";

  document.querySelector("#file").addEventListener("change", async (event) => {
    const file = event.target.files[0];
    if (!file) return;
    const bytes = new Uint8Array(await file.arrayBuffer());

    // Use textContent, not innerHTML: metadata is untrusted text.
    document.querySelector("#prompt").textContent = readAiMetadata(bytes)?.prompt ?? "No prompt found";

    const clean = stripAiMetadata(bytes);
    const link = document.querySelector("#download");
    link.hidden = !clean;
    if (clean) {
      link.href = URL.createObjectURL(new Blob([clean], { type: file.type }));
      link.download = `clean-${file.name}`;
    }
  });
</script>
```

With a bundler, import from `"ai-image-metadata"` instead.

## API

Image functions take the whole file as a `Uint8Array`, Node `Buffer` or `ArrayBuffer`. Nothing throws: other input gives `null`.

| Function | Returns |
|---|---|
| `readAiMetadata(bytes)` | The object below, or `null` if the bytes aren't a PNG, JPEG or WebP |
| `parseA1111Parameters(text)` | `{ prompt, negativePrompt, rawPrompt, rawNegativePrompt, settings }`, or `null` if there is no settings line |
| `extractComfyWorkflow(bytes)` | The ComfyUI workflow JSON string exactly as stored, or `null` |
| `stripAiMetadata(bytes, options?)` | A new `Uint8Array`, or `null` if the file isn't a complete PNG, JPEG or WebP |
| `detectFormat(bytes)` | `"png"`, `"jpeg"`, `"webp"` or `null`, from the file signature |
| `MAX_JSON_CHARS` | `2000000`, the longest JSON text that is parsed |

### `readAiMetadata` result

| Field | Value |
|---|---|
| `format` | `"png"`, `"jpeg"` or `"webp"` |
| `generators` | Any of `"AUTOMATIC1111 / Forge"`, `"ComfyUI"`, `"NovelAI"` |
| `prompt`, `negativePrompt`, `settings` | From the first generator that has a prompt. `settings` is a list of `{ label, value }` strings |
| `a1111` | `{ source, infotext, prompt, negativePrompt, settings }` or `null`. `infotext` is the full text as stored |
| `comfy` | `{ source, prompt, negativePrompt, otherTexts, settings, promptNodes, workflowNodes, workflowJson }` or `null` |
| `novelai` | `{ source, prompt, negativePrompt, settings }` or `null` |
| `digitalSourceTypes` | IPTC codes found, for example `["trainedAlgorithmicMedia"]` |
| `aiDigitalSourceType` | `"trainedAlgorithmicMedia"`, `"compositeWithTrainedAlgorithmicMedia"` or `null` |
| `c2pa` | `{ claimGenerators }` or `null`. The names are read, not verified: signatures are not checked |
| `warnings` | Messages about data that is damaged, compressed or too large to read |

ComfyUI seeds can be larger than a JavaScript number holds exactly, so values are strings with the stored digits (`"18446744073709551615"`).

## Stripping

`stripAiMetadata` removes all metadata, not only AI data: PNG text and time chunks, EXIF (including GPS), XMP, IPTC, comments, unknown extra blocks, and anything after the end of the image. This also removes an IPTC AI label stored in XMP, and extra images appended to a JPEG, such as HDR gain maps.

| Option | Default | Effect |
|---|---|---|
| `removeContentCredentials` | `false` | Also remove C2PA data. It is provenance information, so it is kept unless you ask |
| `removeIcc` | `false` | Also remove the colour profile. Colours may then look different |
| `keepOrientation` | `true` | Keep the EXIF rotation in a minimal EXIF block that holds nothing else |

Kept C2PA data will usually no longer validate, because the file around it has changed.

## Limitations

- **Compressed text is not read.** zTXt and compressed iTXt chunks are not inflated. You get a warning, and stripping still removes them.
- **Pixel watermarks are not removed.** Marks such as SynthID are part of the image itself, and so is the copy of its settings that NovelAI can store in the alpha channel. This package does not detect them either.
- **Labelling rules still apply.** Removing metadata does not change how an image was made, or any duty to disclose that it is AI-generated.
- **No data does not mean no AI.** Many sites and apps drop metadata, and it is easy to edit.
- ComfyUI prompts are found only when a text node is wired directly to a sampler's `positive` or `negative` input. Texts from other graphs are in `comfy.otherTexts`.
- ComfyUI data in EXIF, as written to WebP files by some nodes, is not read. ComfyUI JSON that contains `NaN` or `Infinity` is reported as unreadable.

## Tests

```bash
npm test
```

## License

MIT © [SaveMingo](https://savemingo.com)
