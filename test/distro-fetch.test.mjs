// SPDX-License-Identifier: MIT
// Copyright (C) 2026 OpenAI
// Public Node downloader controls. All releases and caches are disposable/local.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fetchDistro, DistroFetchError } from "../js/node.ts";

const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const payload = Buffer.alloc(3 * 256 * 1024 + 17);
for (let i = 0; i < payload.length; i++) payload[i] = (i * 17 + 9) & 255;

async function fixture(t) {
	const cacheDir = fs.mkdtempSync(path.join(tmpdir(), "unkernel-distro-fetch-"));
	const entry = { name: "fixture", file: "fixture.erofs", size: payload.length, sha256: digest(payload) };
	const index = JSON.stringify({ distros: [entry] });
	const requests = [];
	let imageStatus = 200, imageBody = payload, online = true;
	const server = createServer((req, res) => {
		requests.push(req.url);
		if (!online) { req.socket.destroy(); return; }
		if (req.url === "/distros.json") res.end(index);
		else { res.writeHead(imageStatus); res.end(imageBody); }
	});
	await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
	const releaseUrl = `http://127.0.0.1:${server.address().port}/`;
	const dir = path.join(cacheDir, `url-${digest(releaseUrl).slice(0, 12)}`);
	fs.mkdirSync(dir);
	const file = path.join(dir, entry.file), stages = [];
	const opts = { local: false, releaseUrl, cacheDir, onProgress: p => stages.push(p) };
	t.after(async () => {
		t.mock.restoreAll(); syncBuiltinESMExports();
		server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
		fs.rmSync(cacheDir, { recursive: true, force: true });
	});
	return { file, dir, requests, stages, opts,
		seed: () => { fs.writeFileSync(file, payload); fs.writeFileSync(path.join(dir, "distros.json"), index); },
		fetch: extra => fetchDistro("fixture", { ...opts, ...extra }),
		response: (status, body = payload) => { imageStatus = status; imageBody = body; },
		offline: () => { online = false; },
		check: () => { assert.equal(fs.statSync(file).size, entry.size); assert.equal(digest(fs.readFileSync(file)), entry.sha256); },
		noPart: () => assert.equal(fs.readdirSync(dir).some(n => n.includes(".part-")), false),
	};
}

// Intercept only this fixture's owned image fd. This is never used in timing arms.
function reads(t, file, alter) {
	const open = fs.openSync, read = fs.readSync, close = fs.closeSync, stat = fs.fstatSync;
	const active = new Set(), buffers = new Set(), record = { opens: 0, closes: 0, calls: 0, bytes: 0, maxBuffer: 0, eof: 0 };
	t.mock.method(fs, "openSync", (...args) => {
		const fd = open(...args);
		if (args[0] === file && args[1] === "r") { active.add(fd); record.opens++; }
		return fd;
	});
	t.mock.method(fs, "readSync", (fd, buffer, offset, length, position) => {
		if (!active.has(fd)) return read(fd, buffer, offset, length, position);
		record.calls++; buffers.add(buffer); record.maxBuffer = Math.max(record.maxBuffer, buffer.length);
		const n = alter ? alter({ fd, buffer, offset, length, position, read, call: record.calls }) : read(fd, buffer, offset, length, position);
		record.bytes += n; if (n === 0) record.eof++;
		return n;
	});
	t.mock.method(fs, "closeSync", fd => {
		const owned = active.has(fd);
		const result = close(fd);
		if (owned) {
			active.delete(fd); record.closes++;
			assert.throws(() => stat(fd), e => e.code === "EBADF");
		}
		return result;
	});
	syncBuiltinESMExports();
	return { record, buffers, active, stop: () => { t.mock.restoreAll(); syncBuiltinESMExports(); } };
}

test("warm verification uses one bounded buffer, consumes positive short reads, and closes before done", async t => {
	const f = await fixture(t); f.seed();
	const r = reads(t, f.file, ({ fd, buffer, offset, length, position, read }) => read(fd, buffer, offset, Math.min(length, 4093), position));
	assert.equal(await f.fetch({ onProgress: p => {
		f.stages.push(p);
		if (p.stage === "done") assert.equal(r.active.size, 0);
	} }), f.file);
	assert.deepEqual(f.stages.map(p => p.stage), ["index", "verify", "done"]);
	assert.equal(f.stages.at(-1).cached, true); assert.deepEqual(f.requests, ["/distros.json"]);
	assert.equal(r.record.bytes, payload.length); assert.equal(r.record.eof, 1);
	assert.equal(r.record.maxBuffer, 256 * 1024); assert.equal(r.buffers.size, 1);
	assert.equal(r.record.opens, 1); assert.equal(r.record.closes, 1); assert.ok(r.record.calls > 4);
});

test("a mid-read truncation is not accepted using the earlier stat size", async t => {
	const f = await fixture(t); f.seed();
	const r = reads(t, f.file, ({ fd, buffer, offset, length, position, read, call }) => {
		const n = read(fd, buffer, offset, length, position);
		if (call === 1) fs.truncateSync(f.file, n);
		return n;
	});
	assert.equal(await f.fetch(), f.file);
	assert.equal(f.stages.at(-1).cached, false); assert.deepEqual(f.requests, ["/distros.json", "/fixture.erofs"]);
	assert.equal(r.record.bytes, 256 * 1024); assert.equal(r.record.closes, 1); r.stop(); f.check(); f.noPart();
});

test("a cached read error closes the fd and preserves valid bytes without redownloading", async t => {
	const f = await fixture(t); f.seed();
	const failure = Object.assign(new Error("injected read failure"), { code: "EIO" });
	const r = reads(t, f.file, () => { throw failure; });
	await assert.rejects(f.fetch(), e => e instanceof DistroFetchError && e.cause === failure);
	assert.equal(r.record.opens, 1); assert.equal(r.record.closes, 1); assert.equal(r.active.size, 0);
	assert.deepEqual(f.requests, ["/distros.json"]); r.stop(); f.check(); f.noPart();
	assert.equal(f.stages.some(p => p.stage === "done"), false);
});

test("cancellation at verify leaves the valid cache and opens no image fd", async t => {
	const f = await fixture(t); f.seed(); const ac = new AbortController();
	const reason = new Error("cancel verification"); const r = reads(t, f.file);
	await assert.rejects(f.fetch({ signal: ac.signal, onProgress: p => { f.stages.push(p); if (p.stage === "verify") ac.abort(reason); } }), e => e === reason);
	assert.equal(r.record.opens, 0); assert.equal(f.stages.some(p => p.stage === "done"), false); r.stop(); f.check(); f.noPart();
});

test("cold download, repeat and simultaneous warm callers, then offline cache reuse", async t => {
	const f = await fixture(t);
	assert.equal(await f.fetch(), f.file); assert.equal(f.stages.at(-1).cached, false); f.check(); f.noPart();
	f.requests.length = 0;
	assert.equal(await f.fetch(), f.file);
	assert.deepEqual(await Promise.all([f.fetch(), f.fetch(), f.fetch()]), [f.file, f.file, f.file]);
	assert.deepEqual(f.requests, Array(4).fill("/distros.json")); f.check();
	f.offline(); assert.equal(await f.fetch(), f.file); assert.equal(f.stages.at(-1).cached, true); f.check();
});

for (const kind of ["same-size", "truncated"]) test(`${kind} invalid cache is replaced only by verified download`, async t => {
	const f = await fixture(t); f.seed();
	if (kind === "truncated") fs.truncateSync(f.file, payload.length - 1);
	else { const bad = Buffer.from(payload); bad[bad.length - 1] ^= 255; fs.writeFileSync(f.file, bad); }
	assert.equal(await f.fetch(), f.file); assert.equal(f.stages.at(-1).cached, false);
	assert.deepEqual(f.requests, ["/distros.json", "/fixture.erofs"]); f.check(); f.noPart();
});

for (const kind of ["same-size", "truncated", "http-error"]) test(`${kind} failed download never publishes an image or part file`, async t => {
	const f = await fixture(t);
	if (kind === "truncated") f.response(200, payload.subarray(0, payload.length - 1));
	else if (kind === "same-size") { const bad = Buffer.from(payload); bad[0] ^= 255; f.response(200, bad); }
	else f.response(503, Buffer.alloc(0));
	await assert.rejects(f.fetch(), e => e instanceof DistroFetchError);
	assert.equal(fs.existsSync(f.file), false); f.noPart(); assert.equal(f.stages.some(p => p.stage === "done"), false);
});

test("aborting an active download cleans its owned part; ordinary retry succeeds", async t => {
	const f = await fixture(t), ac = new AbortController(); let admitted = 0;
	await assert.rejects(f.fetch({ signal: ac.signal, onProgress: p => {
		if (p.stage === "download" && p.loaded > 0) { admitted = p.loaded; ac.abort(); }
	} }));
	assert.ok(admitted > 0); assert.equal(fs.existsSync(f.file), false); f.noPart();
	assert.equal(await f.fetch(), f.file); f.check(); f.noPart();
});
