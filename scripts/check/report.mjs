/**
 * What the check prints once every step has finished. Quiet when everything
 * passes (one line with the wall time and the slowest steps); otherwise each
 * failing step's name, how to rerun it and its complete output, then the
 * steps skipped because of it.
 *
 * Pure: it turns results into text, scripts/check.mjs writes it.
 */

/**
 * @typedef {import("./plan.mjs").Step} Step
 * @typedef {object} Result
 * @property {Step} step
 * @property {"passed" | "failed" | "skipped"} status
 * @property {number} [ms]          wall time, for steps that ran
 * @property {number | null} [code] exit code (null when a signal ended it)
 * @property {string | null} [signal]
 * @property {string} [output]      stdout and stderr, interleaved as written
 * @property {number} [peakMB]      the largest single process's peak RSS in the step
 * @property {string} [because]     for a skipped step: the need that didn't pass
 */

/** @param {number} ms */
export function formatDuration(ms) {
  const tenths = Math.round(ms / 100);
  if (tenths < 600) return `${(tenths / 10).toFixed(1)}s`;
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
}

/** How to run one step by hand. @param {Step} step */
export function rerunCommand(step) {
  const env = Object.entries(step.env ?? {}).map(([k, v]) => `${k}=${v} `);
  return env.join("") + step.cmd.join(" ");
}

/** @param {Result} r */
function stepLabel(r) {
  return r.step.group ? `${r.step.name} (${r.step.group})` : r.step.name;
}

/** @param {Result} r */
function exitText(r) {
  return r.signal ? `killed by ${r.signal}` : `exit ${r.code}`;
}

/**
 * Notes for steps whose own peak went well past the memory they're given in
 * STEP_COSTS, so a new heavy test gets a cost before it crowds the budget.
 *
 * @param {Result[]} results
 * @returns {string[]}
 */
export function costNotes(results) {
  return results
    .filter((r) => r.peakMB !== undefined && r.peakMB > r.step.mb * 1.2 && r.peakMB - r.step.mb > 100)
    .map(
      (r) =>
        `note: ${r.step.name} peaked at ${r.peakMB} MB, over the ${r.step.mb} MB it's given; ` +
        `add it to STEP_COSTS in scripts/check/plan.mjs.`
    );
}

/**
 * The whole report.
 *
 * @param {Result[]} results in the order the steps finished
 * @param {{ label: string, wallMs: number, slowest?: number }} run
 * @returns {{ text: string, ok: boolean }}
 */
export function report(results, { label, wallMs, slowest = 3 }) {
  const failed = results.filter((r) => r.status === "failed");
  const skipped = results.filter((r) => r.status === "skipped");
  const lines = [];

  for (const r of failed) {
    lines.push(`✗ ${stepLabel(r)}: ${exitText(r)} after ${formatDuration(r.ms ?? 0)}`);
    lines.push(`  rerun: ${rerunCommand(r.step)}`);
    lines.push("");
    const output = (r.output ?? "").trimEnd();
    lines.push(output === "" ? "  (no output)" : output);
    lines.push("");
  }
  for (const r of skipped) lines.push(`- ${stepLabel(r)}: skipped, ${r.because} didn't pass`);
  if (skipped.length > 0) lines.push("");
  lines.push(...costNotes(results));

  const ran = results.filter((r) => r.status !== "skipped");
  const top = [...ran]
    .sort((a, b) => (b.ms ?? 0) - (a.ms ?? 0))
    .slice(0, slowest)
    .map((r) => `${r.step.name} ${formatDuration(r.ms ?? 0)}`);
  const slow = top.length > 0 ? ` (slowest: ${top.join(", ")})` : "";
  const took = formatDuration(wallMs);
  if (failed.length === 0 && skipped.length === 0) {
    lines.push(`${label}: ${results.length} steps passed in ${took}${slow}`);
  } else {
    const names = failed.map((r) => r.step.name).join(", ");
    const skips = skipped.length > 0 ? `, ${skipped.length} skipped` : "";
    lines.push(`${label}: ${failed.length} of ${results.length} steps failed${skips} in ${took}: ${names}`);
  }
  return { text: lines.join("\n"), ok: failed.length === 0 && skipped.length === 0 };
}
