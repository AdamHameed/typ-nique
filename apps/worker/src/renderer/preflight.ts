import type { RenderFailure, RenderRequest } from "./types.js";

const UNSAFE_PATTERNS = [
  // Module/file inclusion in both call and string forms: #include "x.typ", #import "x.typ": *
  /#\s*include\b/i,
  /#\s*import\b/i,
  /\binclude\s*\(/i,
  /\bimport\s*\(/i,
  // Filesystem readers and data loaders
  /\bread\s*\(/i,
  /\bimage\s*\(/i,
  /\bbibliography\s*\(/i,
  /\bjson\s*\(/i,
  /\byaml\s*\(/i,
  /\bcsv\s*\(/i,
  /\bxml\s*\(/i,
  /\btoml\s*\(/i,
  /\bcbor\s*\(/i,
  /\bplugin\s*\(/i,
  // Dynamic evaluation and raw blocks
  /\beval\s*\(/i,
  /\braw\s*\(/i
] as const;

export function runRenderPreflight(
  request: RenderRequest,
  options: {
    maxSourceBytes: number;
  }
): RenderFailure | null {
  const sourceBytes = Buffer.byteLength(request.source, "utf8");

  if (sourceBytes > options.maxSourceBytes) {
    return {
      ok: false,
      errorCode: "SOURCE_TOO_LARGE",
      message: "Typst source exceeds the configured size limit.",
      cached: false,
      durationMs: 0
    };
  }

  const matchedPattern = UNSAFE_PATTERNS.find((pattern) => pattern.test(request.source));

  if (matchedPattern) {
    return {
      ok: false,
      errorCode: "UNSAFE_SOURCE",
      message: "Typst source uses features that are not allowed in the renderer sandbox.",
      cached: false,
      durationMs: 0
    };
  }

  return null;
}
