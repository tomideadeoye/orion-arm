/**
 * errors.ts — the arm's own copy of the job messages, and nothing else.
 *
 * WHY A COPY: this repo must run on a GitHub runner with no checkout of the Mac's monorepo and no
 * dependency to install. `job/run.mjs` therefore imports node builtins plus this file. The texts
 * below are copied VERBATIM from the source of truth (`packages/core/src/errors/catalog.ts` in the
 * Mac repo, the "cloud job arm" block); the same failure must read the same on both nodes, or the
 * Mac and the runner are enforcing two contracts that only look alike.
 *
 * Editing rule: change the text in the catalog first, then mirror it here in the same commit. The
 * Mac's test suite checks this file parses and that the runner stays dependency-free; it cannot
 * diff the two wordings across repos, so the mirror is a human rule made explicit.
 */

export type ErrorDefinition = { readonly id: string; readonly template: string; readonly domain: string };

export const ERRORS = {
  MISSING_REQUIRED_FIELD: { id: "ORION_MISSING_REQUIRED_FIELD", template: "Missing required field: {0}", domain: "tools-infrastructure" },
  JOB_FLAG_REQUIRED: { id: "ORION_JOB_FLAG_REQUIRED", template: "Missing required flag: {0}", domain: "tools-cli" },
  JOB_KIND_UNKNOWN: { id: "ORION_JOB_KIND_UNKNOWN", template: "Unknown job kind '{0}'. Valid kinds: {1}", domain: "tools-cli" },
  JOB_BRIEF_INVALID_JSON: { id: "ORION_JOB_BRIEF_INVALID_JSON", template: "Job brief is not valid JSON: {0}", domain: "tools-cli" },
  JOB_BRIEF_NOT_OBJECT: { id: "ORION_JOB_BRIEF_NOT_OBJECT", template: "Job brief must be a JSON object, got {0}", domain: "tools-cli" },
  JOB_BRIEF_UNKNOWN_KEY: { id: "ORION_JOB_BRIEF_UNKNOWN_KEY", template: "Job brief key '{0}' is not allowed. Allowed keys: {1}", domain: "tools-cli" },
  JOB_BRIEF_TOO_LARGE: { id: "ORION_JOB_BRIEF_TOO_LARGE", template: "Job brief is {0} bytes, over the {1}-byte cap — split the job instead of shipping a bigger brief.", domain: "tools-cli" },
  JOB_BRIEF_SECRET_SHAPE: { id: "ORION_JOB_BRIEF_SECRET_SHAPE", template: "Job brief looks like it carries a {0}. The brief is the only thing that leaves the Mac; credentials never travel with it.", domain: "tools-cli" },
  JOB_OUTPUT_MISSING: { id: "ORION_JOB_OUTPUT_MISSING", template: "No output.json in {0} — the handler did not finish.", domain: "tools-cli" },
  JOB_FLYER_HTML_TOO_LARGE: { id: "ORION_JOB_FLYER_HTML_TOO_LARGE", template: "Flyer html is {0} bytes, over the {1}-byte cap.", domain: "tools-cli" },
  JOB_FLYER_SCRIPT_REJECTED: { id: "ORION_JOB_FLYER_SCRIPT_REJECTED", template: "Flyer html contains <script — a job brief may not carry executable code.", domain: "tools-cli" },
  JOB_FLYER_DIMENSION_INVALID: { id: "ORION_JOB_FLYER_DIMENSION_INVALID", template: "Flyer {0} must be a positive whole number of pixels, got '{1}'", domain: "tools-cli" },
  JOB_FLYER_NO_RENDERER: { id: "ORION_JOB_FLYER_NO_RENDERER", template: "No chromium renderer here. Run 'bunx playwright install chromium' and retry — {0} was written so the html is not lost.", domain: "tools-cli" },
  JOB_FLYER_RENDER_FAILED: { id: "ORION_JOB_FLYER_RENDER_FAILED", template: "Flyer render failed ({0}): {1}", domain: "tools-cli" },
  JOB_FLYER_PAGE_SIZE_WRONG: { id: "ORION_JOB_FLYER_PAGE_SIZE_WRONG", template: "PDF page came out {0} but {1} was requested — the renderer ignored the @page size ({2}).", domain: "tools-cli" },
  JOB_FLYER_GZIP_INVALID: { id: "ORION_JOB_FLYER_GZIP_INVALID", template: "Flyer html_gz_b64 is not valid gzip: {0}", domain: "tools-cli" },
  JOB_FLYER_HTML_CONFLICT: { id: "ORION_JOB_FLYER_HTML_CONFLICT", template: "Flyer brief carries both html and html_gz_b64 — send exactly one.", domain: "tools-cli" },
  JOB_BRIEF_COMPRESSED: { id: "ORION_JOB_BRIEF_COMPRESSED", template: "compressed html {0} KB -> {1} KB", domain: "tools-cli" },
} as const satisfies Record<string, ErrorDefinition>;

export type ErrorKey = keyof typeof ERRORS;

/** The registry's own failure wording, mirrored so a missing parameter is loud here too. */
const UNFILLED_PARAM = "{0} has no value for parameter {1}, but the call site passed {2}";

/** Fill `{n}` slots from a positional list. Null and undefined are refused, never printed. */
export function errMsg(def: ErrorDefinition, params: readonly unknown[] = []): string {
  return def.template.replace(/\{(\d+)\}/g, (_match, index: string) => {
    const value = params[Number(index)];
    if (value === undefined || value === null) {
      throw new Error(
        UNFILLED_PARAM.replace("{0}", def.template.slice(0, 60))
          .replace("{1}", index)
          .replace("{2}", String(params.length)),
      );
    }
    return String(value);
  });
}
