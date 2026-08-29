// Deterministic coverage for the reconciliation rules in src/reconcile.ts.
//
// This drives the REAL production source, transpiled in memory, rather than a
// copy of it — the same approach as the admin's test-command-guard.mjs. That
// matters here specifically: the rule this file protects was first "proved" by
// a throwaway script that transcribed the function, and a transcription cannot
// fail when the real code changes. Round 7 of the review rejected that as
// non-durable, correctly.
//
// Run by `npm run build`, so repository verification and CI both execute it.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "..", "src", "reconcile.ts"), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.ESNext,
    target: ts.ScriptTarget.ES2022,
  },
  reportDiagnostics: true,
});

const errors = (compiled.diagnostics ?? []).filter(
  (d) => d.category === ts.DiagnosticCategory.Error,
);
assert.equal(errors.length, 0, "reconcile.ts must transpile without diagnostics");

const encoded = Buffer.from(compiled.outputText).toString("base64");
const { createReconciler } = await import(`data:text/javascript;base64,${encoded}`);

/** A reconciler whose renders resolve only when the test says so. */
function harness() {
  const renders = [];
  const r = createReconciler({
    signature: (s) => JSON.stringify(s),
    render: (s) =>
      new Promise((resolve, reject) => renders.push({ state: s, resolve, reject })),
  });
  return {
    r,
    renders,
    /** Settle the oldest in-flight render and let its handlers run. */
    settle: async (ok) => {
      const next = renders.shift();
      assert.ok(next, "expected a render to be in flight");
      ok ? next.resolve() : next.reject(new Error("render failed"));
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}

const A = { stage: 2, participants: ["ky", "bo"] };
const B = { stage: 3, participants: ["ky", "bo"] };

// 1. A first snapshot always rebuilds: the mirror starts empty.
{
  const h = harness();
  h.r.accept(A, "first");
  assert.equal(h.renders.length, 1, "first snapshot must rebuild");
  await h.settle(true);
  assert.deepEqual(h.r.known(), A, "mirror advances once the render succeeds");
  assert.equal(h.r.pending(), null, "marker cleared after success");
}

// 2. THE RULE UNDER TEST. Two byte-identical snapshots delivered while the
//    first rebuild is still in flight must schedule exactly one rebuild.
//    A reconnect flap delivers precisely this; before the fix it rebuilt the
//    cast twice and reset every fairness tally twice.
{
  const h = harness();
  h.r.accept(A, "first");
  await h.settle(true);
  h.r.accept(B, "flap 1");
  h.r.accept(B, "flap 2");
  assert.equal(
    h.renders.length,
    1,
    "two equal snapshots while pending must coalesce into one rebuild",
  );
  await h.settle(true);
  assert.deepEqual(h.r.known(), B);
}

// 3. THE OTHER RULE UNDER TEST. A failed render must leave the mirror behind
//    AND allow the same snapshot to be retried — the marker must not latch.
{
  const h = harness();
  h.r.accept(A, "first");
  await h.settle(true);
  h.r.accept(B, "attempt 1");
  await h.settle(false);
  assert.deepEqual(
    h.r.known(),
    A,
    "a failed render must NOT advance the mirror, or reconciliation stops repairing",
  );
  assert.equal(h.r.pending(), null, "marker cleared on failure so a retry is possible");
  h.r.accept(B, "retry");
  assert.equal(h.renders.length, 1, "the same snapshot must be retryable after a failure");
}

// 4. Coalescing must not swallow a genuinely different snapshot.
{
  const h = harness();
  h.r.accept(A, "first");
  await h.settle(true);
  h.r.accept(B, "b");
  h.r.accept({ stage: 4, participants: [] }, "c");
  assert.equal(h.renders.length, 2, "a different signature while pending must still rebuild");
}

// 5. A snapshot equal to the mirror never rebuilds at all.
{
  const h = harness();
  h.r.accept(A, "first");
  await h.settle(true);
  h.r.accept({ ...A }, "equal");
  assert.equal(h.renders.length, 0, "an unchanged snapshot must not rebuild");
}

// 6. applyLive advances the mirror only when the event actually rendered.
{
  const h = harness();
  h.r.accept(A, "first");
  await h.settle(true);

  let rendered;
  h.r.applyLive((from) => ({ ...from, stage: 9 }), new Promise((res) => (rendered = res)), "spawn");
  rendered();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(h.r.known().stage, 9, "a rendered live event advances the mirror");

  let failed;
  h.r.applyLive(
    (from) => ({ ...from, stage: 99 }),
    new Promise((_, rej) => (failed = rej)),
    "death",
  );
  failed(new Error("did not render"));
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(
    h.r.known().stage,
    9,
    "a live event that failed to render must NOT advance the mirror",
  );
}

console.log("Overlay reconciliation guard passed.");
