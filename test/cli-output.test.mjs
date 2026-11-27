// SPDX-License-Identifier: MIT
// Copyright (C) 2026 OpenAI
// Real CLI pipe/backpressure controls, included in test:api. Uses the built
// vendor bundle unless UNKERNEL_TEST_KERNEL selects another; no user data or
// external services are used.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
const cli = fileURLToPath(new URL('../js/cli.ts', import.meta.url));
const kernel = process.env.UNKERNEL_TEST_KERNEL
	? path.resolve(process.env.UNKERNEL_TEST_KERNEL)
	: fileURLToPath(new URL('../vendor/build/bundle/unkernel.wasm', import.meta.url));
const skip = !existsSync(kernel) && `no ${kernel}; build the bundle or set UNKERNEL_TEST_KERNEL`;
const payloadSize = 1024 * 1024;
const expected = createHash('sha256').update(Buffer.alloc(payloadSize, 88)).digest('hex');

async function run(t, name, { worker, slow = false, exit = 'poweroff -f', timeout = 20, small = false, interrupt = false, broken = false } = {}) {
	const command = small ? 'echo UKCLI-SMALL' : `echo UKCLI-BEGIN; head -c ${payloadSize} /dev/zero | tr '\\0' X; echo; echo UKCLI-END`;
	const input = `{0.5}stty -echo; ${command}; ${exit}\n`;
	const args = [cli, '--kernel', kernel, '--distro', 'none', '--no-net', '--mem', '128', '--timeout', String(timeout), '--input', input, '--stats'];
	if (worker) args.push(`--worker=${worker}`);
	const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
	const chunks = []; let stderr = '', resumed = !slow, killed = false, stdoutText = '';
	child.stdout.on('data', chunk => {
		chunks.push(chunk);
		if (interrupt) { stdoutText += chunk.toString(); if (!killed && stdoutText.includes('\nUKCLI-SMALL\r\n')) { killed = true; child.kill('SIGINT'); } }
	});
	if (slow) child.stdout.pause();
	child.stderr.on('data', chunk => {
		stderr += chunk;
		// The sink deliberately waits for actual guest exit, not a timer.
		// It then consumes all bytes. This exposes process.exit truncation.
		if (slow && stderr.includes('[host] kernel exited:')) { resumed = true; if (broken) child.stdout.destroy(); else child.stdout.resume(); }
	});
	const watchdog = setTimeout(() => { killed = true; child.kill('SIGKILL'); child.stdout.resume(); }, 30000);
	const status = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', (code, signal) => resolve({ code, signal })); });
	clearTimeout(watchdog);
	const stdout = Buffer.concat(chunks), beginMarker = Buffer.from('\nUKCLI-BEGIN\r\n'), endMarker = Buffer.from('\r\nUKCLI-END');
	const begin = stdout.indexOf(beginMarker), end = stdout.indexOf(endMarker, begin + beginMarker.length);
	const payload = begin >= 0 && end >= 0 ? stdout.subarray(begin + beginMarker.length, end) : null;
	const receipt = { name, args, status, resumed, killed, stdoutBytes: stdout.length, payloadBytes: payload?.length ?? null,
		payloadSha256: payload && createHash('sha256').update(payload).digest('hex'), expectedSha256: expected };
	const dir = process.env.UNKERNEL_EVIDENCE_DIR;
	if (dir) {
		mkdirSync(dir, { recursive: true });
		writeFileSync(path.join(dir, `${name}.json`), `${JSON.stringify(receipt, null, 2)}\n`);
		writeFileSync(path.join(dir, `${name}.stdout`), stdout);
		writeFileSync(path.join(dir, `${name}.stderr`), stderr);
	}
	t.diagnostic(JSON.stringify(receipt));
	return { ...receipt, stdout, stderr };
}

for (const worker of [undefined, 'shared', 'messages']) {
	const mode = worker ?? 'inline';
	for (const slow of [false, true]) test(`CLI ${mode}: ${slow ? 'backpressured' : 'flowing'} stdout is complete at poweroff`, { skip, timeout: 35000 }, async t => {
		const r = await run(t, `${mode}-${slow ? 'slow' : 'flowing'}`, { worker, slow });
		assert.deepEqual(r.status, { code: 0, signal: null }); assert.equal(r.killed, false); assert.equal(r.resumed, true);
		assert.equal(r.payloadBytes, payloadSize); assert.equal(r.payloadSha256, expected);
		assert.match(r.stderr, /\[host\] jit:/); assert.equal(r.stderr.match(/kernel exited:/g)?.length, 1);
	});
}

test('CLI preserves restart exit 2 and complete output', { skip, timeout: 35000 }, async t => {
	const r = await run(t, 'restart', { exit: 'reboot -f', slow: true });
	assert.deepEqual(r.status, { code: 2, signal: null }); assert.equal(r.payloadBytes, payloadSize); assert.equal(r.payloadSha256, expected);
});
test('CLI timeout stays 124 and reports its status once', { skip, timeout: 35000 }, async t => {
	const r = await run(t, 'timeout', { small: true, exit: ':', timeout: 1 });
	assert.deepEqual(r.status, { code: 124, signal: null }); assert.match(r.stdout.toString(), /UKCLI-SMALL/);
	assert.equal(r.stderr.match(/kernel exited:/g)?.length, 1);
});
test('CLI ordinary SIGINT remains a signal termination', { skip, timeout: 35000 }, async t => {
	const r = await run(t, 'sigint', { small: true, exit: ':', interrupt: true });
	assert.deepEqual(r.status, { code: null, signal: 'SIGINT' });
});

test('CLI a pipe lost while draining is a nonzero result without an unhandled error', { skip, timeout: 35000 }, async t => {
	const r = await run(t, 'broken-pipe', { slow: true, broken: true });
	assert.deepEqual(r.status, { code: 1, signal: null });
	assert.doesNotMatch(r.stderr, /Unhandled 'error' event/);
});
