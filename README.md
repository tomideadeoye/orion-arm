# orion-arm

The execution arm for bounded jobs handed over from the Mac. Public on purpose: free Actions
minutes, and nothing here is worth hiding.

## The contract

- **A brief carries work, never context.** No contacts, no client records, no credentials, no
  database access, no messaging. If a job needs any of that, it is not a job for this repo.
- **The brief is the only input.** It is capped (16 KB on the wire, 64 KB for `flyer`, whose html
  may travel gzipped as `html_gz_b64`), schema-checked, and refused for unknown keys, `<script>`,
  or credential-shaped text. `job/run.mjs` is the only code that decides this.
- **The runner cannot message anyone, because the code is absent.** `job/run.mjs` imports node
  builtins and `job/errors.ts`, nothing else. That is a guarantee by construction, not a promise.
- **Artifacts are the return path.** Every handler writes `output.json`; a job without one has
  failed, whatever the exit code. The workflow uploads `out/` as `orion-job-output`.
- **The Mac dispatches, this repo executes.** Briefs live under `jobs/inbox/` so
  `workflow_dispatch` can name one by path; the Mac commits it, then triggers the run.

## Run one locally

```bash
bun job/run.mjs --kind echo --brief @jobs/inbox/example-echo.json --out /tmp/armcheck
```

Kinds: `echo` (plumbing proof) and `flyer` (html → PDF + PNG via chromium).
