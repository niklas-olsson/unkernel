// SPDX-License-Identifier: MIT
// Copyright (C) 2026 OpenAI
// Public Node API. Local HTTP fixtures and private caches only.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { fetchDistro } from "../js/node.ts";

const hash = b => createHash("sha256").update(b).digest("hex");
const payload = Buffer.alloc(768 * 1024 + 17, 61);
const entry = { name: "fixture", file: "fixture.erofs", size: payload.length, sha256: hash(payload) };
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const options = { timeout: 15000 };

async function fixture(t, { headers = true } = {}) {
	const cacheDir = fs.mkdtempSync(path.join(tmpdir(), "unkernel-concurrent-image-"));
	const requests = [], pending = [], waiting = [];
	let entries = [entry], online = true, response;
	const server = createServer((req, res) => {
		requests.push(req.url);
		if (!online) { req.socket.destroy(); return; }
		if (req.url.endsWith("/distros.json")) res.end(JSON.stringify({ distros: entries }));
		else {
			pending.push(res);
			if (response) res.writeHead(response.status).end(response.body);
			else if (headers) { res.writeHead(200); res.flushHeaders(); }
			for (const w of waiting.splice(0)) w();
		}
	});
	await new Promise(r => server.listen(0, "127.0.0.1", r));
	const releaseUrl = `http://127.0.0.1:${server.address().port}/`;
	const dir = path.join(cacheDir, `url-${hash(releaseUrl).slice(0, 12)}`), file = path.join(dir, entry.file);
	const opts = { local: false, releaseUrl, cacheDir };
	t.after(async () => {
		server.closeAllConnections(); await new Promise(r => server.close(r));
		fs.rmSync(cacheDir, { recursive: true, force: true });
	});
	return { pending, requests, dir, file, opts,
		fetch: extra => fetchDistro("fixture", { ...opts, ...extra, signal: extra?.signal ? AbortSignal.any([extra.signal, t.signal]) : t.signal }),
		wait: async n => { while (pending.length < n) await new Promise(r => waiting.push(r)); },
		response: value => { response = value; },
		index: value => { entries = value; }, offline: () => { online = false; },
		check: (bytes = payload, target = file) => { assert.equal(hash(fs.readFileSync(target)), hash(bytes)); },
		clean: () => { assert.equal(fs.readdirSync(cacheDir, { recursive: true }).some(n => n.includes(".part-")), false); },
	};
}

function caller(f, extra = {}) {
	const ready = deferred(), positive = deferred(), progress = [];
	const promise = f.fetch({ ...extra, onProgress: p => {
		progress.push({ ...p });
		if (p.stage === "download") { ready.resolve(); if (p.loaded > 0) positive.resolve(); }
		extra.onProgress?.(p);
	} });
	const result = promise.then(value => ({ ok: true, value }), error => ({ ok: false, error }));
	return { ready: ready.promise, positive: positive.promise, progress, result };
}

function checkProgress(c, { late = false } = {}) {
	assert.equal(c.progress[0].stage, "index");
	const bytes = c.progress.filter(p => p.stage === "download").map(p => p.loaded);
	assert.ok(bytes.length); if (!late) assert.equal(bytes[0], 0);
	assert.equal(bytes.at(-1), payload.length);
	for (let i = 1; i < bytes.length; i++) assert.ok(bytes[i] >= bytes[i - 1]);
	assert.equal(c.progress.at(-1).stage, "done"); assert.equal(c.progress.at(-1).cached, false);
	for (const p of c.progress.filter(p => p.stage === "download")) assert.equal(p.total, payload.length);
}

test("three cold callers share one verified image transfer and isolated progress objects", options, async t => {
	const f = await fixture(t);
	const a = caller(f, { onProgress: p => { p.loaded = -999; p.name = "annotated"; } }); await a.ready;
	const b = caller(f), c = caller(f); await Promise.all([b.ready, c.ready]);
	assert.equal(f.pending.length, 1); f.pending[0].end(payload);
	for (const call of [a, b, c]) { assert.equal((await call.result).ok, true); checkProgress(call); }
	f.check(); f.clean(); assert.equal(f.requests.filter(x => x.endsWith(".erofs")).length, 1);
});

test("late and aborting late joiners see cumulative bytes without changing a survivor", options, async t => {
	const f = await fixture(t), prefix = 65536, received = deferred();
	const a = caller(f, { onProgress: p => {
		if (p.stage === "download" && p.loaded === prefix) received.resolve();
	} });
	await a.ready;
	f.pending[0].write(payload.subarray(0, prefix));
	await received.promise;
	const b = caller(f), ac = new AbortController(), reason = { caller: "late" };
	const c = caller(f, { signal: ac.signal, onProgress: p => { if (p.stage === "download") ac.abort(reason); } });
	await b.ready; const stopped = await c.result;
	assert.equal(stopped.ok, false); assert.equal(stopped.error, reason);
	assert.equal(b.progress.find(p => p.stage === "download").loaded, prefix);
	assert.equal(f.pending.length, 1); const count = c.progress.length;
	f.pending[0].end(payload.subarray(prefix));
	assert.equal((await a.result).ok, true); assert.equal((await b.result).ok, true);
	checkProgress(b, { late: true }); assert.equal(c.progress.length, count); f.check(); f.clean();
});

for (const index of [0, 1]) test(`cancel caller ${index} preserves its exact reason and the other caller`, options, async t => {
	const f = await fixture(t), ac = [new AbortController(), new AbortController()], reason = index ? null : new Error("caller canceled");
	const calls = ac.map(controller => caller(f, { signal: controller.signal })); await Promise.all(calls.map(c => c.ready));
	ac[index].abort(reason); const stopped = await calls[index].result;
	assert.equal(stopped.ok, false); assert.equal(stopped.error, reason);
	const count = calls[index].progress.length; f.pending[0].end(payload);
	assert.equal((await calls[1 - index].result).ok, true); assert.equal(calls[index].progress.length, count);
	assert.equal(f.pending.length, 1); f.check(); f.clean();
});

test("reentrant cancellation skips another subscriber's pending progress callback", options, async t => {
	const f = await fixture(t), ac = new AbortController(), reason = "cancel from peer";
	const a = caller(f, { onProgress: p => { if (p.stage === "download" && p.loaded > 0) ac.abort(reason); } }); await a.ready;
	const b = caller(f, { signal: ac.signal }); await b.ready;
	f.pending[0].end(payload); assert.equal((await b.result).error, reason);
	assert.equal((await a.result).ok, true);
	assert.equal(b.progress.filter(p => p.stage === "download").some(p => p.loaded > 0), false); f.check(); f.clean();
});

test("last cancellation cleans owned state and an immediate new call starts a new transfer", options, async t => {
	const f = await fixture(t), ac = [new AbortController(), new AbortController()], reasons = [null, { cancel: 2 }];
	const calls = ac.map(controller => caller(f, { signal: controller.signal })); await Promise.all(calls.map(c => c.ready));
	let settled = false; calls[1].result.then(() => { settled = true; });
	ac[0].abort(reasons[0]); ac[1].abort(reasons[1]);
	const retry = caller(f); assert.equal(settled, false, "retry starts before canceled transfer settles");
	await retry.ready; assert.equal(f.pending.length, 2); f.pending[1].end(payload);
	for (const [i, c] of calls.entries()) { const r = await c.result; assert.equal(r.ok, false); assert.equal(r.error, reasons[i]); }
	assert.equal((await retry.result).ok, true); f.check(); f.clean();
});

test("last cancellation before response headers aborts the transfer and leaves no part", options, async t => {
	const f = await fixture(t, { headers: false }), ac = new AbortController(), reason = new Error("before headers");
	const a = caller(f, { signal: ac.signal }); await f.wait(1); ac.abort(reason);
	assert.equal((await a.result).error, reason); assert.equal(fs.existsSync(f.file), false); f.clean();
});

for (const stage of ["download", "done"]) test(`a throwing ${stage} observer fails only its caller`, options, async t => {
	const f = await fixture(t), a = caller(f); await a.ready;
	const reason = stage === "download" ? null : new Error("observer failed");
	const b = caller(f, { onProgress: p => { if (p.stage === stage) throw reason; } }); await b.ready;
	f.pending[0].end(payload); assert.equal((await b.result).error, reason);
	assert.equal((await a.result).ok, true); f.check(); f.clean();
});

test("a sole throwing observer releases the transfer and permits retry", options, async t => {
	const f = await fixture(t), a = caller(f, { onProgress: p => { if (p.stage === "download") throw null; } });
	assert.equal((await a.result).error, null); assert.equal(fs.existsSync(f.file), false); f.clean();
	const retry = caller(f); await retry.ready; f.pending.at(-1).end(payload);
	assert.equal((await retry.result).ok, true); f.check(); f.clean();
});

test("aborting from done keeps the established completed-success semantics", options, async t => {
	const f = await fixture(t), ac = new AbortController();
	const a = caller(f, { signal: ac.signal, onProgress: p => { if (p.stage === "done") ac.abort("after publication"); } });
	await a.ready; f.pending[0].end(payload); assert.equal((await a.result).ok, true); f.check(); f.clean();
});

for (const kind of ["checksum", "length", "source"]) test(`shared ${kind} failure rejects all callers and allows retry`, options, async t => {
	const f = await fixture(t), a = caller(f), b = caller(f); await Promise.all([a.ready, b.ready]);
	if (kind === "source") {
		f.pending[0].write(payload.subarray(0, 65536)); await a.positive; f.pending[0].destroy();
	} else if (kind === "length") f.pending[0].end(payload.subarray(0, payload.length - 1));
	else { const bad = Buffer.from(payload); bad[0] ^= 255; f.pending[0].end(bad); }
	for (const c of [a, b]) {
		const r = await c.result; assert.equal(r.ok, false); assert.equal(r.error.name, "DistroFetchError");
		assert.equal(r.error.offline, kind === "source"); assert.equal(c.progress.some(p => p.stage === "done"), false);
		assert.match(r.error.message, kind === "source" ? /broke off after/ : /bytes with SHA-256/);
		if (kind === "source") assert.ok(r.error.cause);
	}
	assert.equal(fs.existsSync(f.file), false); f.clean();
	const retry = caller(f); await retry.ready; assert.equal(f.pending.length, 2); f.pending[1].end(payload);
	assert.equal((await retry.result).ok, true); f.check(); f.clean();
});

test("HTTP errors keep their status and allow a clean retry", options, async t => {
	const f = await fixture(t, { headers: false }); f.response({ status: 503, body: "unavailable" });
	const a = caller(f), b = caller(f);
	for (const c of [a, b]) { const r = await c.result; assert.equal(r.ok, false); assert.equal(r.error.offline, false); assert.match(r.error.message, /503/); }
	f.clean(); f.response({ status: 200, body: payload }); const retry = caller(f);
	assert.equal((await retry.result).ok, true); f.check(); f.clean();
});

test("distinct cache, release URL, image and indexed identity never share a transfer", options, async t => {
	const f = await fixture(t), a = caller(f); await a.ready;
	const secondImage = { ...entry, name: "second", file: "second.erofs" }; f.index([entry, secondImage]);
	const b = caller(f, { cacheDir: path.join(f.opts.cacheDir, "other-cache") });
	const c = caller(f, { releaseUrl: f.opts.releaseUrl + "release-two/" });
	const second = fetchDistro("second", { ...f.opts, signal: t.signal });
	await f.wait(4); await Promise.all([b.ready, c.ready]);
	assert.equal(f.pending.length, 4); for (const r of f.pending) r.end(payload);
	for (const call of [a, b, c]) { const r = await call.result; assert.equal(r.ok, true); f.check(payload, r.value); }
	f.check(payload, await second); f.clean();
	// Same path, URL and size, but a changed SHA in a new index: no join with the old download.
	fs.rmSync(f.file); f.index([entry]); const old = caller(f); await old.ready;
	const nextBytes = Buffer.alloc(payload.length, 52), next = { ...entry, size: nextBytes.length, sha256: hash(nextBytes) }; f.index([next]);
	const fresh = caller(f); await fresh.ready; assert.equal(f.pending.length, 6);
	f.pending[4].end(payload); assert.equal((await old.result).ok, true); f.check();
	f.pending[5].end(nextBytes); assert.equal((await fresh.result).ok, true); f.check(nextBytes); f.clean();
	// Same hash but inconsistent size must not inherit an earlier subscriber's success.
	fs.rmSync(f.file); f.index([entry]); const sizeOK = caller(f); await sizeOK.ready;
	f.index([{ ...entry, size: entry.size + 1 }]); const wrongSize = caller(f); await wrongSize.ready;
	assert.equal(f.pending.length, 8); f.pending[6].end(payload); assert.equal((await sizeOK.result).ok, true);
	f.pending[7].end(payload); assert.equal((await wrongSize.result).ok, false); f.check(); f.clean();
});

test("repeated and offline warm hits still verify without image transfers", options, async t => {
	const f = await fixture(t), a = caller(f); await a.ready; f.pending[0].end(payload); assert.equal((await a.result).ok, true);
	const stages = [];
	assert.deepEqual(await Promise.all([f.fetch({ onProgress: p => stages.push(p) }), f.fetch()]), [f.file, f.file]);
	assert.deepEqual(stages.map(p => p.stage), ["index", "verify", "done"]); assert.equal(stages.at(-1).cached, true);
	f.offline(); assert.equal(await f.fetch(), f.file); assert.equal(f.pending.length, 1); f.check(); f.clean();
});

function child(name, args = []) {
	const p = spawn(process.execPath, [fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), ...args], { stdio: ["ignore", "pipe", "pipe"] });
	const stdout = [], stderr = []; p.stdout.on("data", b => stdout.push(b)); p.stderr.on("data", b => stderr.push(b));
	return new Promise((resolve, reject) => {
		p.on("error", reject); p.on("close", (code, signal) => resolve({ code, signal, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString() }));
	});
}

test("writer ENOSPC rejects subscribers, closes temp and can be retried", options, async t => {
	const r = await child("distro-write-error.mjs"); t.diagnostic(JSON.stringify(r));
	assert.equal(r.code, 0, r.stderr); assert.equal(r.signal, null);
	assert.deepEqual(JSON.parse(r.stdout), { rejected: true, clean: true, retry: true });
});

test("independent processes still own independent temporary files", options, async t => {
	const f = await fixture(t);
	const calls = [child("distro-fetch-child.mjs", [JSON.stringify(f.opts)]), child("distro-fetch-child.mjs", [JSON.stringify(f.opts)])];
	await f.wait(2); for (const r of f.pending) r.end(payload);
	for (const r of await Promise.all(calls)) { assert.equal(r.code, 0, r.stderr); assert.equal(r.signal, null); assert.equal(JSON.parse(r.stdout).sha256, entry.sha256); }
	assert.equal(f.pending.length, 2); f.check(); f.clean();
});
