// SPDX-License-Identifier: MIT
// Copyright (C) 2026 OpenAI
// Host protocol and shell control-flow checks. No VM, application install or browser is used.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { after, test } from "node:test";
import { appBenchDone, appBenchResults } from "./app-bench-result.mjs";

const names = ["claude-help", "npm-version", "bun-cpu", "node-cpu", "node-e0", "claude-version", "bun-build", "mixed"];
const expected = names.flatMap((name, i) => Array.from({ length: name === "mixed" ? 1 : 2 }, (_, n) =>
	({ name, run: n + 1, ms: (n + 1) * 100 + i + 1, rc: 0 })));
const lines = expected.map(({ name, run, ms, rc }) => `RES ${name} ${run} ${ms} rc=${rc}`);
const output = `${lines.join("\n")}\nALL-DONE\n`;
const options = { runs: 2, code: 0, signal: null };
const capture = process.env.APP_BENCH_TEST_OUTPUT;
const scratch = capture ? path.resolve(capture) : mkdtempSync(path.join(tmpdir(), "app-bench-test-"));
if (capture) mkdirSync(scratch); // refuse to mix a new capture with old evidence
after(() => { if (!capture) rmSync(scratch, { recursive: true, force: true }); });

test("protocol requires complete stdout lines and the exact successful row set", () => {
	assert.deepEqual(appBenchResults(output, options), expected);
	assert.deepEqual(appBenchResults(output.replaceAll("\n", "\r\n"), options), expected);
	assert.deepEqual(appBenchResults(`${[...lines].reverse().join("\n")}\nALL-DONE\n`, options), expected);
	for (const tail of ["ALL-", "ALL-DONE", "ALL-DONE\r", "ALL-DONE-extra\n"]) assert.equal(appBenchDone(`${lines.join("\n")}\n${tail}`), false);
	assert.equal(appBenchDone(output), true);
	assert.equal(appBenchDone("ALL-DONE\r\n"), true);
	const bad = [
		output.replace("rc=0", "rc=7"), output.replace(`${lines[0]}\n`, ""),
		output.replace("ALL-DONE\n", `${lines[0]}\nALL-DONE\n`),
		output.replace("claude-help", "unknown"), output.replace(" 101 rc=0", " nope rc=0"),
		output.replace(" 101 rc=0", " 9007199254740992 rc=0"),
		output.replace("ALL-DONE\n", ""), output + "ALL-DONE\n", output + lines[0] + "\n", "ALL-DONE\n" + lines.join("\n") + "\n",
		output.replace("ALL-DONE\n", "ALL-DONE"), output.replace("ALL-DONE\n", "ALL-DONE\r"),
		output.replace("ALL-DONE\n", "ALL-\rDONE\n"), output + "RES incomplete",
	];
	for (const value of bad) assert.throws(() => appBenchResults(value, options));
	for (const status of [{ code: 9 }, { code: null, signal: "SIGINT" }, { killed: true }])
		assert.throws(() => appBenchResults(output, { ...options, ...status }));
	assert.deepEqual(appBenchResults(output, { ...options, code: null, signal: "SIGINT", stoppedAfterDone: true }), expected);
});

function fixture(name) {
	const dir = path.join(scratch, name);
	mkdirSync(path.join(dir, "test"), { recursive: true });
	mkdirSync(path.join(dir, "js"));
	mkdirSync(path.join(dir, "vendor/build/profile"), { recursive: true });
	for (const f of ["app-bench.mjs", "app-bench-result.mjs"]) copyFileSync(path.join(import.meta.dirname, f), path.join(dir, "test", f));
	copyFileSync(path.join(import.meta.dirname, "fixtures/app-bench-cli.mjs"), path.join(dir, "js/cli.ts"));
	writeFileSync(path.join(dir, "vendor/build/profile/debian-node.img"), "host protocol fixture, not an image\n");
	writeFileSync(path.join(dir, "bundle.wasm"), "host protocol fixture, not Wasm\n");
	return dir;
}
function run(dir, id, mode = "valid", { stats = true, rounds = 1, bundles = ["sample=bundle.wasm"], barrier = false } = {}) {
	const args = ["test/app-bench.mjs", ...(stats ? ["--stats"] : []), "--runs", "2", "--rounds", String(rounds), ...bundles];
	const child = spawn(process.execPath, args, { cwd: dir, env: { ...process.env, BENCH_TEST_ID: id, BENCH_TEST_CASE: mode, BENCH_TEST_BARRIER: barrier ? "1" : "" }, stdio: ["ignore", "pipe", "pipe"] });
	let stdout = "", stderr = "", error, timedOut = false;
	child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
	child.stdout.on("data", d => { stdout += d; }); child.stderr.on("data", d => { stderr += d; });
	child.on("error", e => { error = e.message; });
	const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, 12000);
	return new Promise(resolve => child.on("close", (code, signal) => {
		clearTimeout(timer);
		const result = { id, mode, args, code, signal, error, timedOut, stdout, stderr };
		writeFileSync(path.join(dir, `${id}.result.json`), JSON.stringify(result, null, 2) + "\n");
		resolve(result);
	}));
}
function runDir(r) {
	const match = /^app-bench evidence: (.+)$/m.exec(r.stderr);
	assert.ok(match, r.stderr);
	return match[1];
}
function receipts(r) {
	const dir = runDir(r);
	return readdirSync(dir).filter(n => n.endsWith(".json") && n !== "run.json").sort().map(n => ({ file: path.join(dir, n), ...JSON.parse(readFileSync(path.join(dir, n), "utf8")) }));
}
function completed(r, valid) {
	assert.equal(r.error, undefined); assert.equal(r.timedOut, false); assert.equal(r.signal, null);
	assert.equal(r.code, valid ? 0 : 1, r.stderr);
	assert.equal(r.stdout.includes("| command |"), valid, r.stdout);
	const records = receipts(r);
	assert.ok(records.length);
	assert.equal(records.every(v => v.valid), valid);
	for (const meta of records) {
		const stem = meta.file.slice(0, -5);
		assert.match(readFileSync(`${stem}.stdout`, "utf8"), new RegExp(`fixture ${r.id} call=`));
		assert.match(readFileSync(`${stem}.stderr`, "utf8"), new RegExp(`contract-sentinel ${r.id} call=`));
		assert.match(readFileSync(`${stem}.log`, "utf8"), /contract-sentinel/);
	}
	return records;
}
function hashes(dir) {
	return Object.fromEntries(readdirSync(dir).sort().map(n => [n, createHash("sha256").update(readFileSync(path.join(dir, n))).digest("hex")]));
}
function table(r) {
	const rows = r.stdout.split("\n").filter(l => /^\| (?:claude|npm|bun|node|mixed)/.test(l));
	assert.deepEqual(rows.map(l => l.split(" | ")[0].slice(2)), names.flatMap(n => n === "mixed" ? ["mixed first"] : [`${n} first`, `${n} later`]));
	for (const [i, row] of rows.entries()) assert.ok(row.includes(`| ${expected[i].ms} (${expected[i].ms}-${expected[i].ms})`), row);
}
function latest(dir, result) {
	const value = readFileSync(path.join(dir, "app-bench-sample-1.log"), "utf8");
	assert.match(value, /ALL-DONE\n/); assert.match(value, /\[kwemu-stats\] contract-sentinel/);
	assert.ok(receipts(result).some(v => readFileSync(v.file.slice(0, -5) + ".log", "utf8") === value));
}
async function waitFor(file) {
	const limit = Date.now() + 8000;
	while (!existsSync(file)) { assert.ok(Date.now() < limit, `fixture did not reach barrier: ${file}`); await delay(5); }
}

for (const valid of [true, false]) {
	test(`two consecutive identical ${valid ? "valid" : "invalid"} stats invocations preserve independent evidence`, async () => {
		const dir = fixture(`repeat-${valid ? "valid" : "invalid"}`);
		const a = await run(dir, "one", valid ? "valid" : "failed-command"); completed(a, valid);
		const before = hashes(runDir(a));
		const b = await run(dir, "two", valid ? "valid" : "failed-command"); completed(b, valid);
		assert.notEqual(runDir(a), runDir(b)); assert.deepEqual(hashes(runDir(a)), before);
		if (valid) { table(a); table(b); }
		latest(dir, b);
	});
	test(`two simultaneous identical ${valid ? "valid" : "invalid"} stats invocations reserve separate evidence`, async () => {
		const dir = fixture(`simultaneous-${valid ? "valid" : "invalid"}`);
		const mode = valid ? "valid" : "failed-command";
		const jobs = [run(dir, "left", mode, { barrier: true }), run(dir, "right", mode, { barrier: true })];
		try { await Promise.all([waitFor(path.join(dir, "left.ready")), waitFor(path.join(dir, "right.ready"))]); }
		finally { writeFileSync(path.join(dir, "release"), "both children admitted before either may finish\n"); }
		const [a, b] = await Promise.all(jobs);
		completed(a, valid); completed(b, valid); assert.notEqual(runDir(a), runDir(b));
		if (valid) { table(a); table(b); }
		const value = readFileSync(path.join(dir, "app-bench-sample-1.log"), "utf8");
		assert.ok([a, b].some(r => readFileSync(receipts(r)[0].file.slice(0, -5) + ".log", "utf8") === value));
		assert.notEqual(value.includes("fixture left"), value.includes("fixture right"));
	});
}

test("sanitized name collisions retain all attempts, rotating CLI order and first/later table order", async () => {
	const dir = fixture("sanitized-names");
	const r = await run(dir, "collision", "reordered", { rounds: 2, bundles: ["same-name=bundle.wasm,BUN_CPU=150", "same_name=bundle.wasm,NODE_CPU=40"] });
	const records = completed(r, true); assert.equal(records.length, 4); table(r);
	const calls = [1, 2, 3, 4].map(n => JSON.parse(readFileSync(path.join(dir, `collision.cli-${n}.json`), "utf8")));
	assert.deepEqual(calls.map(v => /RUNS=2 (\S+) sh/.exec(v.argv[v.argv.indexOf("--input") + 1])[1]), ["BUN_CPU=150", "NODE_CPU=40", "NODE_CPU=40", "BUN_CPU=150"]);
	for (const call of calls) {
		assert.ok(call.argv.includes("--snapshot")); assert.ok(call.argv.includes("--no-net")); assert.ok(call.argv.includes("--stats"));
		assert.ok(call.argv[call.argv.indexOf("--input") + 1].endsWith("; sudo poweroff -f\\n"));
	}
	for (const round of [1, 2]) assert.match(readFileSync(path.join(dir, `app-bench-same_name-${round}.log`), "utf8"), /contract-sentinel/);
});

for (const mode of ["nonstats", "chunks"]) test(`${mode}: complete stdout marker allows intentional SIGINT`, async () => {
	const dir = fixture(mode); const r = await run(dir, "call", mode, { stats: false });
	const [meta] = completed(r, true); table(r);
	assert.equal(meta.code, null); assert.equal(meta.signal, "SIGINT"); assert.equal(meta.stoppedAfterDone, true); assert.equal(meta.killed, false);
	assert.equal(JSON.parse(readFileSync(path.join(dir, "call.signal.json"), "utf8")).phase, "complete");
	assert.equal(existsSync(path.join(dir, "app-bench-sample-1.log")), false);
});

for (const mode of ["failed-command", "missing-row", "later-failed", "child-failed", "stderr-marker", "duplicate-row", "unterminated"]) {
	test(`${mode}: invalid whole comparison has no table and retains evidence`, async () => {
		const dir = fixture(mode); const r = await run(dir, "call", mode, { rounds: mode === "later-failed" ? 2 : 1 });
		const records = completed(r, false);
		if (mode === "later-failed") { assert.equal(records.length, 2); assert.equal(records[0].valid, true); assert.equal(records[1].valid, false); }
		if (mode === "child-failed") assert.equal(records[0].code, 9);
		if (mode === "stderr-marker" || mode === "unterminated") assert.equal(records[0].stoppedAfterDone, false);
	});
}

test("stderr-only marker does not cause nonstats SIGINT", async () => {
	const dir = fixture("stderr-marker-nonstats"); const r = await run(dir, "call", "stderr-marker", { stats: false });
	const [meta] = completed(r, false); assert.equal(meta.code, 0); assert.equal(meta.signal, null); assert.equal(meta.stoppedAfterDone, false);
});

test("real shell control flow exposes mixed/version failures and stops after failed fixture generation", async () => {
	const dir = path.join(scratch, "shell");
	const tools = path.join(dir, "tools"), inputs = path.join(dir, "inputs");
	mkdirSync(tools, { recursive: true }); mkdirSync(inputs);
	for (const name of ["cpu.js", "gen-ts.js"]) writeFileSync(path.join(inputs, name), "");
	const stub = `#!/bin/sh
case "\${0##*/} $*" in
  "bun cpu.js 50") [ "$FAIL_CASE" = mixed ] && { echo 23 >> "$FAILURES"; exit 23; } ;;
  "claude --version")
    if [ "$FAIL_CASE" = versions ] && [ ! -f "$FIRED" ]; then touch "$FIRED"; echo 21 >> "$FAILURES"; exit 21; fi ;;
  "node gen-ts.js "*) [ "$FAIL_CASE" = prepare ] && { echo 25 >> "$FAILURES"; echo fixture-generation-failed >&2; exit 25; }; touch "$2" ;;
esac
exit 0
`;
	for (const name of ["claude", "bun", "npm", "node"]) writeFileSync(path.join(tools, name), stub, { mode: 0o755 });
	// Change only fixture locations. The production shell's control flow runs unchanged.
	const script = readFileSync(path.join(import.meta.dirname, "app-bench.sh"), "utf8")
		.replaceAll("/t/guest/app/", "../inputs/").replace("d=/tmp/app-bench", "d=.");
	writeFileSync(path.join(dir, "app-bench.sh"), script);
	for (const mode of ["ok", "mixed", "versions", "prepare"]) {
		const workDir = path.join(dir, `guest-${mode}`);
		mkdirSync(workDir);
		rmSync(path.join(dir, "fired"), { force: true });
		writeFileSync(path.join(dir, "failures"), "");
		const env = { ...process.env, PATH: `${tools}:${process.env.PATH}`, RUNS: "2", FAIL_CASE: mode, FIRED: path.join(dir, "fired"), FAILURES: path.join(dir, "failures") };
		delete env.ASLR; delete env.BUN_CPU; delete env.NODE_CPU;
		const child = spawn("sh", [path.join(dir, "app-bench.sh")], { cwd: workDir, env, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "", stderr = "", error, timedOut = false;
		child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
		child.stdout.on("data", d => { stdout += d; }); child.stderr.on("data", d => { stderr += d; }); child.on("error", e => { error = e.message; });
		const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, 8000);
		const status = await new Promise(resolve => child.on("close", (code, signal) => { clearTimeout(timer); resolve({ code, signal }); }));
		const injected = readFileSync(path.join(dir, "failures"), "utf8").trim().split("\n").filter(Boolean);
		writeFileSync(path.join(dir, `${mode}.result.json`), JSON.stringify({ mode, ...status, stdout, stderr, error, timedOut, injected }, null, 2) + "\n");
		assert.equal(error, undefined); assert.equal(timedOut, false); assert.equal(status.signal, null);
		assert.equal(status.code, mode === "prepare" ? 1 : 0);
		assert.equal(appBenchDone(stdout), mode !== "prepare");
		if (mode === "ok") { assert.equal(appBenchResults(stdout, options).length, 15); assert.deepEqual(injected, []); }
		else assert.throws(() => appBenchResults(stdout, { ...options, ...status }));
		if (mode === "mixed") { assert.match(stdout, /^RES mixed 1 \d+ rc=23$/m); assert.deepEqual(injected, ["23"]); }
		if (mode === "versions") { assert.match(stdout, /^RES claude-version 1 \d+ rc=21$/m); assert.deepEqual(injected, ["21"]); }
		if (mode === "prepare") { assert.equal(stdout.split("\n").filter(l => l.startsWith("RES ")).length, 12); assert.deepEqual(injected, ["25"]); assert.match(stderr, /fixture-generation-failed/); }
	}
});
