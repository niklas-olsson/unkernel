// SPDX-License-Identifier: MIT
// Copyright (C) 2026 OpenAI
// Complete I/O on local snapshot bases and atomically created data images.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { createImageFromKwsparse, openDisk } from "../js/node/disk.ts";
import { encodeKwsparse } from "../js/core/kwsparse.ts";

const B = 4096;
const data = Uint8Array.from({ length: B * 3 }, (_, i) => 1 + i % 251);
const template = encodeKwsparse({ size: B * 4, blocks: [[0, data.slice(0, B)], [2, data.slice(B, 2 * B)]] });

function fixture(t: TestContext) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kw-file-io-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return path.join(dir, "disk.img");
}

// The test owns this object. Clean public sources expose only FileBase.close();
// the reviewed ownership overlay exposes close() on the wrapper instead.
// Select one owner now, never a second fallback after calling close().
function snapshotCleanup(disk: Awaited<ReturnType<typeof openDisk>>): () => void {
	const snapshot = disk as typeof disk & { close?: () => void; base: { close(): void } };
	const owner = typeof snapshot.close === "function" ? snapshot : snapshot.base;
	return owner.close!.bind(owner);
}

test("snapshot file: a positive short read is completed, including read-modify-write", async (t) => {
	const file = fixture(t);
	fs.writeFileSync(file, data);
	const d = await openDisk(file, { snapshot: true });
	t.after(snapshotCleanup(d));
	const read = fs.readSync;
	let calls = 0;
	t.mock.method(fs, "readSync", (fd: number, view: Uint8Array, offset: number, length: number, position: number) => {
		calls++;
		return read(fd, view, offset, Math.min(length, 317), position);
	});
	const got = new Uint8Array(data.length);
	await d.read(0, [got]);
	assert.deepEqual(got, data);
	assert.ok(calls > 1);
	const replacement = Uint8Array.of(7, 8, 9);
	await d.write(B + 29, [replacement]);
	const changed = data.slice(); changed.set(replacement, B + 29);
	await d.read(0, [got]);
	assert.deepEqual(got, changed);
	assert.deepEqual(fs.readFileSync(file), Buffer.from(data), "snapshot left the base untouched");
});

test("snapshot file: EOF keeps zero padding and a failed read remains retryable", async (t) => {
	const file = fixture(t);
	fs.writeFileSync(file, data);
	const d = await openDisk(file, { snapshot: true });
	t.after(snapshotCleanup(d));
	const got = new Uint8Array(B).fill(0xee);
	await d.read(data.length - 512, [got]);
	assert.deepEqual(got.subarray(0, 512), data.subarray(-512));
	assert.ok(got.subarray(512).every((x) => x === 0));
	const error = Object.assign(new Error("ordinary read failure"), { code: "EIO" });
	const mock = t.mock.method(fs, "readSync", () => { throw error; });
	assert.throws(() => d.read(0, [got]), (e) => e === error);
	mock.mock.restore();
	await d.read(0, [got]);
	assert.deepEqual(got, data.subarray(0, B));
});

test("createImageFromKwsparse: complete positive short writes before publishing", async (t) => {
	const file = fixture(t);
	const write = fs.writeSync;
	let calls = 0;
	const mock = t.mock.method(fs, "writeSync", (fd: number, view: Uint8Array, offset: number, length: number, position: number) => {
		calls++;
		return write(fd, view, offset, Math.min(length, 317), position);
	});
	assert.deepEqual(await createImageFromKwsparse(file, template), { size: B * 4, blocks: 2 });
	mock.mock.restore();
	const want = new Uint8Array(B * 4);
	want.set(data.subarray(0, B)); want.set(data.subarray(B, 2 * B), B * 2);
	assert.deepEqual(fs.readFileSync(file), Buffer.from(want));
	assert.ok(calls > 2);
	await assert.rejects(createImageFromKwsparse(file, template), { code: "EEXIST" });
	assert.deepEqual(fs.readFileSync(file), Buffer.from(want));
});

for (const failure of ["zero", "error"] as const) test(`createImageFromKwsparse: ${failure} after a short write publishes nothing, cleans up and retries`, async (t) => {
	const file = fixture(t);
	const write = fs.writeSync;
	const error = Object.assign(new Error("ordinary disk full"), { code: "ENOSPC" });
	let calls = 0;
	const mock = t.mock.method(fs, "writeSync", (fd: number, view: Uint8Array, offset: number, length: number, position: number) => {
		if (++calls === 1) return write(fd, view, offset, Math.min(length, 317), position);
		if (failure === "zero") return 0;
		throw error;
	});
	await assert.rejects(createImageFromKwsparse(file, template), failure === "zero" ? /write made no progress/ : (e) => e === error);
	mock.mock.restore();
	assert.deepEqual(fs.readdirSync(path.dirname(file)), []);
	await createImageFromKwsparse(file, template);
	const want = new Uint8Array(B * 4);
	want.set(data.subarray(0, B)); want.set(data.subarray(B, 2 * B), B * 2);
	assert.deepEqual(fs.readFileSync(file), Buffer.from(want));
});
