export type ImageFormat = "png" | "jpeg" | "webp";
export type AiGenerator = "AUTOMATIC1111 / Forge" | "ComfyUI" | "NovelAI";
export interface Setting { label: string; value: string }

/** Uint8Array, Node Buffer, other typed array, or ArrayBuffer with the whole file. */
export type ImageBytes = ArrayBuffer | ArrayBufferView;

export interface A1111Info {
  /** Where it was found: `PNG text "parameters"` or `EXIF UserComment`. */
  source: string;
  /** The complete text exactly as stored. */
  infotext: string;
  prompt: string | null;
  negativePrompt: string | null;
  settings: Setting[];
}

export interface ComfyInfo {
  source: string;
  /** Text node wired directly to a sampler's `positive` input, exactly as stored. */
  prompt: string | null;
  negativePrompt: string | null;
  /** Other prompt texts, whose role is unknown. */
  otherTexts: string[];
  /** Settings of the first sampler, and the model file names. */
  settings: Setting[];
  /** Node count of the API graph ("prompt"). */
  promptNodes: number | null;
  /** Node count of the UI graph ("workflow"). */
  workflowNodes: number | null;
  /** The "workflow" JSON text exactly as stored. */
  workflowJson: string | null;
}

export interface NovelAiInfo {
  source: string;
  prompt: string | null;
  negativePrompt: string | null;
  settings: Setting[];
}

export interface AiMetadata {
  format: ImageFormat;
  /** Tools whose generation data was found. */
  generators: AiGenerator[];
  /** Prompt, negative prompt and settings of the first generator that has a prompt. */
  prompt: string | null;
  negativePrompt: string | null;
  settings: Setting[];
  a1111: A1111Info | null;
  comfy: ComfyInfo | null;
  novelai: NovelAiInfo | null;
  /** IPTC digital source type codes found in XMP, PNG text or C2PA data. */
  digitalSourceTypes: string[];
  /** The first of those codes that means generative AI, or null. */
  aiDigitalSourceType: "trainedAlgorithmicMedia" | "compositeWithTrainedAlgorithmicMedia" | null;
  /** Set when the file holds C2PA data (Content Credentials). Names are read, not verified. */
  c2pa: { claimGenerators: string[] } | null;
  /** Problems that may have hidden some data. */
  warnings: string[];
}

export interface A1111Parameters {
  /** Prompt with each line trimmed, as the web UI reads it. */
  prompt: string;
  negativePrompt: string;
  /** Prompt lines as written. */
  rawPrompt: string;
  rawNegativePrompt: string;
  settings: Setting[];
}

export interface StripOptions {
  /** Also remove C2PA / JUMBF data. Default false. */
  removeContentCredentials?: boolean;
  /** Also remove the ICC colour profile, which can change how colours look. Default false. */
  removeIcc?: boolean;
  /** Keep an EXIF orientation other than 1 in a minimal EXIF block. Default true. */
  keepOrientation?: boolean;
}

/** A new Uint8Array over its own ArrayBuffer, so it can go straight into `new Blob([...])`. */
export type StrippedBytes = Uint8Array & { readonly buffer: ArrayBuffer };

/** Largest JSON text that is parsed, in characters. */
export declare const MAX_JSON_CHARS: number;
export declare function detectFormat(bytes: ImageBytes): ImageFormat | null;
export declare function readAiMetadata(bytes: ImageBytes): AiMetadata | null;
export declare function parseA1111Parameters(text: string): A1111Parameters | null;
export declare function extractComfyWorkflow(bytes: ImageBytes): string | null;
export declare function stripAiMetadata(bytes: ImageBytes, options?: StripOptions): StrippedBytes | null;
