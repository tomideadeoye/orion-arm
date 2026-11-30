#!/usr/bin/env bun
/**
 * job/run.mjs — the dispatcher a cloud runner and this Mac both run, identically.
 *
 * WHY: some work is bounded and boring — render a flyer to PDF and PNG, prove a payload round
 * trips — and it has no business needing the Mac awake. But "run it in the cloud" is how a
 * personal system leaks itself: a runner gets a checkout of a private repo, and the lazy version
 * of this feature hands it a database URL and a messaging bridge "just in case". So the contract
 * here is deliberately narrow:
 *
 *   · the BRIEF is the only input, it is capped at 16 KB on the wire (64 KB for `flyer`, whose
 *     html may travel gzipped as `html_gz_b64`), and a handler declares which keys it accepts —
 *     an unknown key is refused, not ignored;
 *   · this file imports node builtins and its own `errors.ts` — nothing else. No orion_node, no
 *     messaging bridge, no database client, no path outside this repo. A cloud runner cannot
 *     message anyone because the code to do it is absent;
 *   · every handler writes `output.json` in its outDir, and the runner refuses to call a job
 *     finished if that file is missing — the artifact is the proof, not the exit code.
 *
 * A job brief carries work, never context: no contacts, no client records, no credentials. The
 * credential check below is a backstop, not the policy.
 *
 *   bun job/run.mjs --kind echo  --brief '{"hello":"world"}' --out /tmp/job
 *   bun job/run.mjs --kind flyer --brief @brief.json         --out /tmp/job
 *   bun job/run.mjs --kind echo  --brief <base64 json>       --out out   # what Actions runs
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync, gunzipSync } from "node:zlib";
import { ERRORS, errMsg } from "./errors.ts";

/** The cap the constraint names, applied to the brief exactly as it travels. A brief bigger than
 *  this is a job designed wrong — unless it is a flyer, which is overridden per handler below. */
export const BRIEF_MAX_BYTES = 16 * 1024;

/** A flyer's inline CSS does not fit in 16 KB and never will: a real page is 40–80 KB. The html
 *  ships gzipped as `html_gz_b64`, so the wire cap can be higher for this kind without making the
 *  boundary vague — 64 KB of gzip is ~200 KB of html, and the decoded html is capped separately. */
export const FLYER_BRIEF_MAX_BYTES = 64 * 1024;

/** The decoded ceiling, so a tiny gzip cannot expand into a multi-megabyte page. */
const FLYER_HTML_MAX_BYTES = 200 * 1024;

const msg = (e) => String(e?.message ?? e);
const nodeName = () => process.env.ORION_JOB_NODE || "local";
const briefBytes = (brief) => Buffer.byteLength(JSON.stringify(brief), "utf8");
const kb = (bytes) => Math.round(bytes / 1024);

/** Shapes that must never travel, whatever the handler. Deliberately narrow: a flyer legitimately
 *  contains an email address, so a broad address pattern would refuse real work. */
const SECRET_SHAPES = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "private key"],
  [/\bghp_[A-Za-z0-9]{20,}/, "GitHub token"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/, "GitHub token"],
  [/\bsk-[A-Za-z0-9]{20,}/, "API key"],
  [/\bAKIA[0-9A-Z]{16}\b/, "AWS access key"],
  [/postgres(?:ql)?:\/\/[^\s:@/]+:[^\s@]+@/, "database URL with a password"],
];

function refuseSecrets(text) {
  for (const [shape, label] of SECRET_SHAPES) {
    if (shape.test(text)) throw new Error(errMsg(ERRORS.JOB_BRIEF_SECRET_SHAPE, [label]));
  }
}

/**
 * The schema gate, in one place. `allowed === null` means the handler takes an open envelope
 * (echo exists to prove the plumbing, so refusing its keys would defeat it); every other handler
 * names its keys and anything else is refused.
 */
function enforceBriefSchema(brief, allowed) {
  if (brief === null || typeof brief !== "object" || Array.isArray(brief)) {
    throw new Error(errMsg(ERRORS.JOB_BRIEF_NOT_OBJECT, [Array.isArray(brief) ? "array" : typeof brief]));
  }
  if (allowed) {
    const unknown = Object.keys(brief).filter((k) => !allowed.includes(k));
    if (unknown.length) {
      throw new Error(errMsg(ERRORS.JOB_BRIEF_UNKNOWN_KEY, [unknown[0], allowed.join(", ")]));
    }
  }
  refuseSecrets(JSON.stringify(brief));
  return brief;
}

/** Measure the brief as it will be sent, not as the caller happened to type it. */
function capBrief(brief, maxBytes = BRIEF_MAX_BYTES) {
  const size = briefBytes(brief);
  if (size > maxBytes) throw new Error(errMsg(ERRORS.JOB_BRIEF_TOO_LARGE, [size, maxBytes]));
  return brief;
}

/**
 * The outbound shape of a validated brief — called by `scripts/job.mjs` before it dispatches, so
 * the dispatcher never invents a wire form the runner would refuse.
 *
 * A brief that already fits the shared 16 KB cap travels verbatim, which keeps small jobs
 * readable in `jobs/inbox/`. A flyer whose html pushes it over is gzipped into `html_gz_b64`;
 * the note returned alongside is what makes that visible instead of silent.
 */
export function packBrief(handler, job) {
  const max = handler.maxBytes ?? BRIEF_MAX_BYTES;
  const plain = handler.wire(job);
  const plainBytes = briefBytes(plain);
  if (plainBytes <= BRIEF_MAX_BYTES) return { wire: plain, note: null };
  if (!handler.compress) {
    throw new Error(errMsg(ERRORS.JOB_BRIEF_TOO_LARGE, [plainBytes, max]));
  }
  const wire = handler.compress(job);
  const packedBytes = briefBytes(wire);
  if (packedBytes > max) throw new Error(errMsg(ERRORS.JOB_BRIEF_TOO_LARGE, [packedBytes, max]));
  return { wire, note: errMsg(ERRORS.JOB_BRIEF_COMPRESSED, [kb(plainBytes), kb(packedBytes)]) };
}

/**
 * Read a brief from the three forms the CLI accepts: inline JSON, `@file`, or base64 (which is
 * what the workflow passes, because a dispatch input is a single line). Only the shape is parsed
 * here; each handler's validate() owns its own fields.
 */
export function parseBrief(raw) {
  const text = String(raw ?? "").trim();
  if (!text) throw new Error(errMsg(ERRORS.JOB_FLAG_REQUIRED, ["--brief"]));
  const source = text.startsWith("@") ? readFileSync(resolve(text.slice(1)), "utf8") : text;
  const body = source.trim().startsWith("{") ? source : Buffer.from(source, "base64").toString("utf8");
  try {
    return JSON.parse(body);
  } catch (e) {
    throw new Error(errMsg(ERRORS.JOB_BRIEF_INVALID_JSON, [msg(e).slice(0, 160)]));
  }
}

function writeOutput(outDir, value) {
  const file = join(outDir, "output.json");
  writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
  return file;
}

function listFiles(dir) {
  return readdirSync(dir)
    .flatMap((n) => {
      const p = join(dir, n);
      return statSync(p).isDirectory() ? listFiles(p).map((f) => join(n, f)) : [n];
    })
    .sort();
}

/** A file name that cannot escape outDir and cannot surprise a shell. */
function slug(value) {
  return String(value).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+/, "").slice(0, 80) || "flyer";
}

// ── handlers ─────────────────────────────────────────────────────────────────

/** The plumbing proof. Round trips an arbitrary envelope so dispatch → artifact can be trusted
 *  before any real handler is used. Output is the brief, a timestamp and the node name — nothing
 *  read from the environment beyond that label, so no secret can end up in the artifact. */
const echo = {
  name: "echo",
  describe: "Echo the brief back with a timestamp and the node name — proves dispatch and artifact collection.",
  allowed: null,
  maxBytes: BRIEF_MAX_BYTES,
  /** Structural gate only — the wire cap lives in validate(), where the handler knows its own. */
  decode(brief) {
    return enforceBriefSchema(brief, null);
  },
  validate(brief) {
    return capBrief(echo.decode(brief), BRIEF_MAX_BYTES);
  },
  wire: (job) => job,
  run(brief, outDir) {
    const out = { brief, at: new Date().toISOString(), node: nodeName() };
    writeOutput(outDir, out);
    return out;
  },
};

const FLYER_KEYS = ["html", "html_gz_b64", "name", "width", "height"];
const FLYER_WIDTH = 1080;
const FLYER_HEIGHT = 1350;

/**
 * The html may arrive plain (`html`) or gzipped-then-base64 (`html_gz_b64`). Gzip exists because
 * a real flyer's inline CSS is 40–80 KB and base64 of it would push a JSON brief past every
 * sensible wire cap; compressed it is usually 15–25 KB. `maxOutputLength` is the bomb guard: a
 * 60 KB gzip that expands past the decoded ceiling fails as a refused brief, not as a kill.
 *
 * Exactly one form is allowed. Both is a caller bug, not a preference, and silence would let two
 * different htmls ride in the same brief.
 */
function decodeFlyerHtml(brief) {
  const plain = brief.html !== undefined;
  const packed = brief.html_gz_b64 !== undefined;
  if (plain && packed) throw new Error(errMsg(ERRORS.JOB_FLYER_HTML_CONFLICT));
  if (!plain && !packed) throw new Error(errMsg(ERRORS.MISSING_REQUIRED_FIELD, ["html"]));

  if (plain) {
    if (typeof brief.html !== "string" || !brief.html.trim()) {
      throw new Error(errMsg(ERRORS.MISSING_REQUIRED_FIELD, ["html"]));
    }
    return brief.html;
  }

  if (typeof brief.html_gz_b64 !== "string" || !brief.html_gz_b64.trim()) {
    throw new Error(errMsg(ERRORS.MISSING_REQUIRED_FIELD, ["html_gz_b64"]));
  }
  let decoded;
  try {
    decoded = gunzipSync(Buffer.from(brief.html_gz_b64, "base64"), {
      maxOutputLength: FLYER_HTML_MAX_BYTES + 1024,
    });
  } catch (e) {
    throw new Error(errMsg(ERRORS.JOB_FLYER_GZIP_INVALID, [msg(e).slice(0, 120)]));
  }
  const html = decoded.toString("utf8");
  if (!html.trim()) throw new Error(errMsg(ERRORS.JOB_FLYER_GZIP_INVALID, ["decoded to empty text"]));
  return html;
}

/** Chromium honours `@page` in CSS pixels, so the brief's width/height drive the PDF page and the
 *  screenshot viewport from the same numbers. Injected rather than required in the html: a flyer
 *  brief should never have to know how it is being rendered.
 *
 *  `print-color-adjust: exact` is load-bearing, not polish: chromium's print-to-pdf does not print
 *  background colours by default, so without it a flyer's background drops out of the PDF while it
 *  survives in the PNG — two artifacts that disagree. Verified by rendering and looking at the PDF,
 *  not by assuming the property is honoured. */
function withPageStyle(html, width, height) {
  const style = `<style>@page{size:${width}px ${height}px;margin:0}`
    + `html,body{margin:0;padding:0;-webkit-print-color-adjust:exact;print-color-adjust:exact}</style>`;
  return /<\/head>/i.test(html) ? html.replace(/<\/head>/i, `${style}</head>`) : `${style}${html}`;
}

/**
 * Where chromium lives.
 *
 * WHY A BINARY AND NOT `bunx playwright pdf`: this is recorded because it cost a render. The
 * `playwright pdf` CLI exposes no `preferCSSPageSize` and no width/height, so Chromium lays the
 * flyer out at the requested size and then prints it onto the DEFAULT paper — a 600x800 flyer came
 * out clipped into the corner of a Letter page, and no CLI flag fixes it. The browser binary that
 * `bunx playwright install chromium` installs prints `@page { size: … }` correctly (MediaBox
 * 450x600pt for a 600x800px brief), so that is the renderer. Playwright is still what provides and
 * installs the browser; nothing here imports it, and nothing is added to package.json.
 *
 * The /usr/bin entries are a runner image's own Chrome, used only if the versioned cache layout
 * ever shifts. Missing entirely is a distinct outcome from a failed render.
 */
function revOf(name) {
  return Number(name.split("-").pop()) || 0;
}

function chromiumBinary() {
  const explicit = process.env.ORION_CHROME_PATH;
  if (explicit && existsSync(explicit)) return explicit;
  const roots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    join(homedir(), ".cache", "ms-playwright"),
    join(homedir(), "Library", "Caches", "ms-playwright"),
  ].filter(Boolean);
  const rels = [
    ["chrome-linux", "chrome"],
    ["chrome-linux64", "chrome"],
    ["chrome-linux", "headless_shell"],
    ["chrome-headless-shell-linux64", "chrome-headless-shell"],
    ["chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"],
    ["chrome-headless-shell-mac-arm64", "chrome-headless-shell"],
    ["chrome-headless-shell-mac-x64", "chrome-headless-shell"],
  ];
  for (const root of roots) {
    let entries = [];
    try {
      entries = readdirSync(root);
    } catch {
      continue; // no browser cache at this location — try the next one
    }
    // Newest revision first: the newest build is the one the current playwright installed.
    const dirs = entries.filter((n) => n.startsWith("chromium")).sort((a, b) => revOf(b) - revOf(a));
    for (const dir of dirs) {
      for (const parts of rels) {
        const candidate = join(root, dir, ...parts);
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  for (const candidate of ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"]) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** Headless flags that make a render deterministic without a display: pixels are CSS pixels
 *  (`--force-device-scale-factor=1`, or a Retina Mac silently doubles them), no scrollbar, and
 *  `--disable-dev-shm-usage` because a container's /dev/shm is small enough to kill the render. */
const CHROME_FLAGS = [
  "--headless",
  "--disable-gpu",
  "--no-sandbox",
  "--hide-scrollbars",
  "--disable-dev-shm-usage",
  "--force-device-scale-factor=1",
];

/** Both the page count and the page box, read from the file rather than assumed. A flyer that is
 *  three pages long, or printed on the wrong paper, is a wrong deliverable and must be visible. */
function measurePdf(file) {
  const raw = readFileSync(file).toString("latin1");
  const pages = (raw.match(/\/Type\s*\/Page[^s]/g) || []).length || 1;
  const box = raw.match(/\/MediaBox\s*\[\s*0\s+0\s+([\d.]+)\s+([\d.]+)\s*\]/);
  return { pages, pageBox: box ? [Number(box[1]), Number(box[2])] : null };
}

const flyer = {
  name: "flyer",
  describe: "Render flyer html to <name>.pdf and <name>.png with chromium (installed by the workflow, never a dependency).",
  allowed: FLYER_KEYS,
  maxBytes: FLYER_BRIEF_MAX_BYTES,
  /** Structure and the decoded html, without the wire cap: packBrief() needs a decoded job to
   *  decide whether it must compress before the cap can be judged. */
  decode(brief) {
    enforceBriefSchema(brief, FLYER_KEYS);
    const html = decodeFlyerHtml(brief);

    // The decoded page, not the envelope, is where a credential would hide behind base64.
    refuseSecrets(html);

    const htmlBytes = Buffer.byteLength(html, "utf8");
    if (htmlBytes > FLYER_HTML_MAX_BYTES) {
      throw new Error(errMsg(ERRORS.JOB_FLYER_HTML_TOO_LARGE, [htmlBytes, FLYER_HTML_MAX_BYTES]));
    }
    // A brief is data. If it carries script, the runner becomes an execution service for whoever
    // can dispatch — the one thing a shared runner must never be.
    if (/<script/i.test(html)) throw new Error(errMsg(ERRORS.JOB_FLYER_SCRIPT_REJECTED));

    const dim = (label, value, fallback) => {
      if (value === undefined) return fallback;
      if (!Number.isInteger(value) || value <= 0 || value > 10_000) {
        throw new Error(errMsg(ERRORS.JOB_FLYER_DIMENSION_INVALID, [label, String(value)]));
      }
      return value;
    };

    return {
      html,
      name: brief.name === undefined ? "flyer" : slug(brief.name),
      width: dim("width", brief.width, FLYER_WIDTH),
      height: dim("height", brief.height, FLYER_HEIGHT),
    };
  },
  /** The gate the runner applies to whatever actually arrived: per-kind wire cap, then decode. */
  validate(brief) {
    const job = flyer.decode(brief);
    capBrief(brief, FLYER_BRIEF_MAX_BYTES);
    return job;
  },
  wire(job) {
    return { html: job.html, name: job.name, width: job.width, height: job.height };
  },
  compress(job) {
    return {
      html_gz_b64: gzipSync(Buffer.from(job.html, "utf8")).toString("base64"),
      name: job.name,
      width: job.width,
      height: job.height,
    };
  },
  run(brief, outDir) {
    // Idempotent on an already-decoded job: decode() (not validate()) is what normalises defaults,
    // because the wire cap has already been applied by main() to the form that arrived.
    const job = flyer.decode(brief);
    const htmlPath = join(outDir, "index.html");
    writeFileSync(htmlPath, withPageStyle(job.html, job.width, job.height));

    const pdfPath = join(outDir, `${job.name}.pdf`);
    const pngPath = join(outDir, `${job.name}.png`);
    const url = pathToFileURL(htmlPath).href;
    const marker = join(outDir, "NEEDS_RENDER");

    // Keep the html and say what to run. A failed render that throws the html away costs the
    // caller the only expensive part of the job.
    const refuse = (reason, step) => {
      writeFileSync(marker, `${reason}\n\nhtml: ${basename(htmlPath)}\nstep: ${step ?? "render"}\n`);
      throw new Error(reason);
    };

    const bin = chromiumBinary();
    if (!bin) refuse(errMsg(ERRORS.JOB_FLYER_NO_RENDERER, [basename(htmlPath)]), "locate");

    const renders = [
      { label: "pdf", out: pdfPath, args: ["--no-pdf-header-footer", `--print-to-pdf=${pdfPath}`, url] },
      {
        label: "png",
        out: pngPath,
        args: [`--window-size=${job.width},${job.height}`, `--screenshot=${pngPath}`, url],
      },
    ];

    for (const step of renders) {
      const res = spawnSync(bin, [...CHROME_FLAGS, ...step.args], { cwd: outDir, encoding: "utf8", timeout: 240_000 });
      if (res.status !== 0 || !existsSync(step.out)) {
        const detail = `${res.stdout || ""}${res.stderr || ""}`.trim().split("\n").slice(-2).join(" | ").slice(0, 300);
        refuse(errMsg(ERRORS.JOB_FLYER_RENDER_FAILED, [step.label, detail || `exit ${res.status ?? "?"}`]), step.label);
      }
    }

    const measured = measurePdf(pdfPath);
    const expected = [job.width * 0.75, job.height * 0.75]; // CSS px → PDF points at 96dpi
    const offBy = measured.pageBox
      ? Math.max(Math.abs(measured.pageBox[0] - expected[0]), Math.abs(measured.pageBox[1] - expected[1]))
      : Infinity;
    if (offBy > 2) {
      const want = `${Math.round(expected[0])}x${Math.round(expected[1])}pt`;
      const got = measured.pageBox ? `${Math.round(measured.pageBox[0])}x${Math.round(measured.pageBox[1])}pt` : "no MediaBox";
      refuse(errMsg(ERRORS.JOB_FLYER_PAGE_SIZE_WRONG, [got, want, basename(pdfPath)]), "pdf");
    }

    const out = {
      kind: "flyer",
      name: job.name,
      bytes: statSync(pdfPath).size,
      pages: measured.pages,
      renderer: "chromium",
      page_box: measured.pageBox.map((n) => Math.round(n)),
      width: job.width,
      height: job.height,
      html_bytes: Buffer.byteLength(job.html, "utf8"),
      files: [basename(pdfPath), basename(pngPath), basename(htmlPath)],
      at: new Date().toISOString(),
      node: nodeName(),
    };
    writeOutput(outDir, out);
    return out;
  },
};

/** The registry. `scripts/job.mjs` reads its keys to validate `--kind`, so a kind exists here or
 *  it does not exist anywhere. */
export const HANDLERS = { echo, flyer };

export const kinds = () => Object.keys(HANDLERS).sort();

// ── CLI ──────────────────────────────────────────────────────────────────────

function main() {
  const argv = process.argv.slice(2);
  const opt = (flag) => {
    const i = argv.indexOf(flag);
    return i === -1 ? undefined : argv[i + 1];
  };

  const kind = opt("--kind");
  if (!kind) throw new Error(errMsg(ERRORS.JOB_FLAG_REQUIRED, ["--kind"]));
  const handler = HANDLERS[kind];
  if (!handler) throw new Error(errMsg(ERRORS.JOB_KIND_UNKNOWN, [kind, kinds().join(", ")]));

  const rawBrief = opt("--brief");
  if (!rawBrief) throw new Error(errMsg(ERRORS.JOB_FLAG_REQUIRED, ["--brief"]));
  const outDirArg = opt("--out");
  if (!outDirArg) throw new Error(errMsg(ERRORS.JOB_FLAG_REQUIRED, ["--out"]));

  const started = Date.now();
  const brief = handler.validate(parseBrief(rawBrief));
  mkdirSync(outDirArg, { recursive: true });
  // ABSOLUTE, always. Chromium is spawned with cwd=outDir, so a relative `--out out`
  // turned `out/x.pdf` into `out/out/x.pdf` and the first cloud flyer died on
  // "Failed to write file" (2026-11-30). A path handed to a child process must not
  // depend on that child's cwd.
  const outDir = resolve(outDirArg);
  handler.run(brief, outDir);

  const output = join(outDir, "output.json");
  if (!existsSync(output)) throw new Error(errMsg(ERRORS.JOB_OUTPUT_MISSING, [outDir]));

  // One line, machine-readable: the workflow log and a human both read this.
  console.log(JSON.stringify({
    ok: true,
    kind: handler.name,
    out: resolve(outDir),
    files: listFiles(outDir),
    ms: Date.now() - started,
  }));
}

if (import.meta.main) {
  try {
    main();
  } catch (e) {
    console.error(msg(e));
    process.exit(1);
  }
}
