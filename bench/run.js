#!/usr/bin/env node
// Measures what an agent reads, writes and waits for. See bench/README.md.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { answers, tasks } from "./tasks.js";

const median = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];

export function summarizeSamples(samples) {
  return Object.fromEntries(Object.entries(samples).map(([name, runs]) => {
    const rows = runs[0].rows.map((row, n) => ({
      ...row,
      ms: median(runs.map((r) => r.rows[n].ms)),
      missing: [...new Set(runs.flatMap((r, i) => r.rows[n].missing.map((m) => (runs.length > 1 ? `run ${i + 1}: ${m}` : m))))],
      unexpectedErrors: [...new Set(runs.flatMap((r, i) => r.rows[n].unexpectedErrors.map((e) => (runs.length > 1 ? `run ${i + 1}: ${e}` : e))))],
    }));
    const sum = (key) => rows.reduce((total, row) => total + row[key], 0);
    const { toolTokens } = runs[0];
    return [name, {
      toolTokens, rows,
      total: { read: sum("read"), written: sum("written"), all: sum("read") + sum("written") + toolTokens * rows.length, calls: sum("calls"), turns: sum("turns"), processes: sum("processes"), ms: sum("ms") },
    }];
  }));
}

async function main() {
const { values: options } = parseArgs({
  options: {
    baseline: { type: "string" },
    runs: { type: "string", default: "3" },
    latency: { type: "string", default: "250" },
    flow: { type: "string", default: "after" },
    json: { type: "boolean", default: false },
  },
});
let encode;
try {
  ({ encode } = await import("gpt-tokenizer/encoding/o200k_base"));
} catch {
  console.error("Install the tokenizer first: npm install --no-save gpt-tokenizer");
  process.exit(1);
}
const tokens = (value) => encode(typeof value === "string" ? value : JSON.stringify(value), { disallowedSpecial: new Set() }).length;

const root = fileURLToPath(new URL("..", import.meta.url));
const tmpRoot = join(root, "tmp");
mkdirSync(tmpRoot, { recursive: true });
const work = mkdtempSync(join(tmpRoot, "bench-"));
const log = join(work, "calls.log");
const cleanupWork = () => {
  if (!process.env.BENCH_DUMP) rmSync(work, { recursive: true, force: true });
};

/** A fake `gws`: a shell script, because its start time (~10 ms) is near the real one (~14 ms). */
function writeFakeGws() {
  const quote = (text) => `'${text.replaceAll("'", "'\\''")}'`;
  const latency = Number(options.latency) / 1000;
  const cases = answers.map(({ argv, out, err, code, trips }, n) => {
    writeFileSync(join(work, `${n}.out`), out);
    writeFileSync(join(work, `${n}.err`), err);
    return `${quote(argv.join(" "))}) n=${n}; code=${code}; wait=${(trips * latency).toFixed(3)};;`;
  });
  const path = join(work, "gws");
  writeFileSync(path, `#!/bin/sh
echo x >> ${quote(log)}
case "$*" in
${cases.join("\n")}
*) echo "FAKE GWS: unknown command: $*" >&2; exit 99;;
esac
[ "$wait" = 0.000 ] || sleep "$wait"
cat ${quote(work)}/$n.err >&2
cat ${quote(work)}/$n.out
exit $code
`);
  chmodSync(path, 0o755);
}

const resultText = (result) => result.content.map((block) => block.text).join("\n");
/** The agent can decode base64 mail bodies itself, so a fact in one of them counts. */
const readable = (text) => {
  const bodies = [...text.matchAll(/"data": ?"([\w-]+)"/g)].map((m) => Buffer.from(m[1], "base64url").toString("utf8"));
  return [text, ...bodies].join("\n");
};

async function runFlow(serverPath, flow, variantName) {
  writeFileSync(log, "");
  const client = new Client({ name: "bench", version: "1.0.0" });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    env: { ...process.env, PATH: `${work}:${process.env.PATH}` },
    stderr: "inherit",
  }));
  try {
    const { tools } = await client.listTools();
    const toolTokens = tokens(tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })));
    const rows = [];
    for (const task of tasks) {
      const steps = (flow === "after" && task.after) || task.before;
      const expectedErrorSteps = new Set(
        (variantName === "1.0.0" && task.expectErrorStepsBaseline) ||
        (flow === "after" && task.expectErrorStepsAfter) ||
        (flow === "before" && task.expectErrorStepsBefore) ||
        task.expectErrorSteps ||
        [],
      );
      const started = readFileSync(log, "utf8").length / 2;
      const row = { name: task.name, turns: steps.length, calls: 0, read: 0, written: 0, unexpectedErrors: [] };
      let seen = "";
      const begin = performance.now();
      for (let stepIdx = 0; stepIdx < steps.length; stepIdx += 1) {
        const step = steps[stepIdx];
        const calls = Array.isArray(step[0]) ? step : [step];
        const results = await Promise.all(calls.map(([name, args]) => client.callTool({ name, arguments: args })));
        results.forEach((result, n) => {
          const text = resultText(result);
          if (text.includes("FAKE GWS")) throw new Error(`${task.name}: ${text}`);
          if (Boolean(result.isError) !== expectedErrorSteps.has(stepIdx)) {
            row.unexpectedErrors.push(`step ${stepIdx} call ${n}: expected isError=${expectedErrorSteps.has(stepIdx)}, got ${Boolean(result.isError)} (${text.slice(0, 80)})`);
          }
          row.calls += 1;
          row.read += tokens(text);
          row.written += tokens({ name: calls[n][0], arguments: calls[n][1] });
          seen += `${text}\n`;
        });
      }
      row.ms = performance.now() - begin;
      row.processes = readFileSync(log, "utf8").length / 2 - started;
      const text = readable(seen);
      const requiredFacts = (flow === "after" && task.factsAfter) ||
        (flow === "before" && variantName !== "1.0.0" && task.factsBefore) ||
        task.facts;
      row.missing = requiredFacts.filter((fact) => !text.includes(fact) && !text.includes(JSON.stringify(fact).slice(1, -1)));
      rows.push(row);
      if (process.env.BENCH_DUMP) writeFileSync(join(work, `${flow}-${task.name.replace(/\W+/g, "-")}.txt`), seen);
    }
    return { toolTokens, rows };
  } finally {
    await client.close();
  }
}

const current = join(root, "index.js");
const variants = options.baseline
  ? { "1.0.0": [resolve(options.baseline), "before"], "same calls": [current, "before"], "new calls": [current, "after"] }
  : { [options.flow]: [current, options.flow] };
const samples = Object.fromEntries(Object.keys(variants).map((name) => [name, []]));
try {
  writeFakeGws();
  for (let run = 0; run < Number(options.runs); run += 1) {
    for (const [name, [path, flow]] of Object.entries(variants)) samples[name].push(await runFlow(path, flow, name));
  }
} finally {
  cleanupWork();
}

const summary = summarizeSamples(samples);
if (options.json) {
  console.log(JSON.stringify(summary, null, 2));
} else {
  const names = Object.keys(summary);
  const table = (rows) => rows.forEach((row) => console.log(`| ${row.join(" | ")} |`));
  const cell = (row, toolTokens) => `${row.read + row.written + toolTokens} / ${row.calls} / ${Math.round(row.ms)}`;
  console.log(`Tokens (tool list + calls + results) / calls / ms, API latency ${options.latency} ms, median of ${options.runs}\n`);
  table([["Task", ...names], ["---", ...names.map(() => "---:")]]);
  table(tasks.map((task, n) => [task.name, ...names.map((name) => cell(summary[name].rows[n], summary[name].toolTokens))]));
  console.log();
  table([["Total", ...names], ["---", ...names.map(() => "---:")]]);
  table([["Tool list, once", ...names.map((name) => summary[name].toolTokens)]]);
  for (const key of ["read", "written", "all", "calls", "turns", "processes", "ms"]) {
    table([[key === "all" ? "all tokens, tool list in each task" : key, ...names.map((name) => `${Math.round(summary[name].total[key])}${name === names[0] ? "" : ` (${((summary[name].total[key] / summary[names[0]].total[key] - 1) * 100).toFixed(1)}%)`}`)]]);
  }
}
const missing = Object.entries(summary).flatMap(([name, { rows }]) => rows.filter((row) => row.missing.length).map((row) => `${name}: ${row.name}: ${row.missing.slice(0, 5).join(" | ")}`));
const unexpected = Object.entries(summary).flatMap(([name, { rows }]) => rows.filter((row) => row.unexpectedErrors.length).map((row) => `${name}: ${row.name}: ${row.unexpectedErrors.join(" | ")}`));
if (missing.length) {
  console.error(`\nFacts that the agent did not get:\n${missing.join("\n")}`);
  process.exitCode = 1;
}
if (unexpected.length) {
  console.error(`\nUnexpected tool error statuses:\n${unexpected.join("\n")}`);
  process.exitCode = 1;
}
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  await main();
}
