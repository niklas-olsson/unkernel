// SPDX-License-Identifier: MIT
// Copyright (C) 2026 OpenAI
// Controlled child for the real host benchmark caller tests, not a guest emulator.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

const id = process.env.BENCH_TEST_ID;
const mode = process.env.BENCH_TEST_CASE;
// A regressed caller must not leave this fixture's keepalive behind.
setTimeout(() => { process.stderr.write("fixture watchdog\n"); process.exit(124); }, 10000).unref();
const counter = `${id}.calls`;
const call = existsSync(counter) ? Number(readFileSync(counter, "utf8")) + 1 : 1;
writeFileSync(counter, String(call));
writeFileSync(`${id}.cli-${call}.json`, JSON.stringify({ argv: process.argv.slice(2), pid: process.pid, mode, id, call }));
const input = process.argv[process.argv.indexOf("--input") + 1];
const runs = Number(/RUNS=(\d+)/.exec(input)[1]);
const names = ["claude-help", "npm-version", "bun-cpu", "node-cpu", "node-e0", "claude-version", "bun-build", "mixed"];
let rows = names.flatMap((name, index) => Array.from({ length: name === "mixed" ? 1 : runs }, (_, n) =>
	`RES ${name} ${n + 1} ${(n + 1) * 100 + index + 1} rc=0`));
if (mode === "failed-command") rows[0] = rows[0].replace("rc=0", "rc=7");
if (mode === "missing-row") rows.shift();
if (mode === "later-failed" && call === 2) rows[0] = rows[0].replace("rc=0", "rc=2");
if (mode === "duplicate-row") rows.push(rows[0]);
if (mode === "reordered") rows.reverse();

if (process.env.BENCH_TEST_BARRIER) {
	writeFileSync(`${id}.ready`, String(process.pid));
	while (!existsSync("release")) await delay(5);
}
process.stdout.write(`fixture ${id} call=${call}\n${rows.join("\n")}\n`);
process.stderr.write(`[kwemu-stats] contract-sentinel ${id} call=${call}\n`);
if (mode === "stderr-marker") {
	process.stderr.write("ALL-DONE\n");
} else if (mode === "unterminated") {
	process.stdout.write("ALL-DONE");
} else if (mode === "chunks" || mode === "nonstats") {
	let phase = "rows";
	process.on("SIGINT", () => {
		writeFileSync(`${id}.signal.json`, JSON.stringify({ signal: "SIGINT", phase, call }));
		process.removeAllListeners("SIGINT");
		process.kill(process.pid, "SIGINT");
	});
	if (mode === "chunks") {
		phase = "prefix";
		process.stdout.write("ALL-");
		await delay(40);
		phase = "unterminated";
		process.stdout.write("DONE\r");
		await delay(40);
		phase = "complete";
		process.stdout.write("\n");
	} else {
		phase = "complete";
		process.stdout.write("ALL-DONE\n");
	}
	setInterval(() => {}, 1000); // the real nonstats caller must stop us
} else {
	process.stdout.write("ALL-DONE\n");
}
if (mode === "child-failed") process.exitCode = 9;
