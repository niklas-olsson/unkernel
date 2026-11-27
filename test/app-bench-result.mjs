// SPDX-License-Identifier: MIT
// Copyright (C) 2026 OpenAI
// Only a complete stdout line can finish the benchmark. A chunk ending in
// ALL-DONE (or ALL-DONE\r) may still be followed by more text, not a newline.
export const appBenchDone = (stdout) => /(?:^|\n)ALL-DONE\r?\n/.test(stdout);

/** Validate one whole boot and return rows in the guest script's command/run order. */
export function appBenchResults(stdout, { runs, code, signal, stoppedAfterDone = false, killed = false }) {
	if (!Number.isSafeInteger(runs) || runs < 1) throw new Error("runs must be a positive integer");
	if (killed || !(code === 0 && signal === null || stoppedAfterDone && signal === "SIGINT")) {
		throw new Error(`CLI failed: code=${code}, signal=${signal}, watchdog=${killed}`);
	}
	const lines = stdout.replace(/\r\n/g, "\n").split("\n");
	const tail = lines.pop(); // an incomplete final chunk is not a protocol line
	if (/^(?:RES(?:\s|$)|ALL-DONE)/.test(tail)) throw new Error("unterminated protocol line");
	const done = lines.indexOf("ALL-DONE");
	if (done < 0 || lines.lastIndexOf("ALL-DONE") !== done) throw new Error("missing or repeated ALL-DONE");
	if (lines.slice(done + 1).some((l) => /^RES(?:\s|$)/.test(l))) throw new Error("result after ALL-DONE");
	const expected = new Map();
	for (const name of ["claude-help", "npm-version", "bun-cpu", "node-cpu", "node-e0", "claude-version", "bun-build", "mixed"]) {
		for (let run = 1; run <= (name === "mixed" ? 1 : runs); run++) expected.set(`${name} ${run}`, null);
	}
	for (const line of lines.filter((l) => /^RES(?:\s|$)/.test(l))) {
		const m = /^RES (\S+) (\d+) (\d+) rc=(\d+)$/.exec(line);
		if (!m) throw new Error(`malformed result: ${line}`);
		const [, name, runText, msText, rcText] = m;
		const run = Number(runText), ms = Number(msText), rc = Number(rcText), key = `${name} ${run}`;
		if (![run, ms, rc].every(Number.isSafeInteger)) throw new Error(`invalid number: ${line}`);
		if (!expected.has(key) || expected.get(key) !== null) throw new Error(`unexpected or repeated result: ${line}`);
		if (rc !== 0) throw new Error(`command failed: ${line}`);
		expected.set(key, { name, run, ms, rc });
	}
	const missing = [...expected].filter(([, value]) => value === null).map(([key]) => key);
	if (missing.length) throw new Error(`missing results: ${missing.join(", ")}`);
	return [...expected.values()];
}
