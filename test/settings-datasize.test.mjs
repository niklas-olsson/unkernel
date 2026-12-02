// SPDX-License-Identifier: MIT
// Copyright (C) 2026 OpenAI
// Host-only checks of the Settings/URL size contract. No DOM, browser disk or web/test suite.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

// config.ts's build-provided image URLs and unrelated browser capability defaults.
const fixture = (source) => "data:text/javascript," + encodeURIComponent(source);
globalThis.__KW_WISP__ = [];
globalThis.location = new URL("https://fixture.invalid/");
globalThis.__KW_BUILD__ = { repo: "https://fixture.invalid/unkernel", commit: "host-control", dirty: false };
const hooks = registerHooks({
	resolve(specifier, context, next) {
		if (specifier === "virtual:unkernel-kernel") return { shortCircuit: true, url: fixture("export const distros = [];") };
		if (specifier === "./sdk.ts" && context.parentURL?.endsWith("/web/src/config.ts")) return { shortCircuit: true, url: fixture(`
			export const DEFAULT_MEMORY_FALLBACK_MIB = [128];
			export const autoMemoryMiB = () => ({ mib: 256, why: "test" });
			export const kernelUrl = new URL("https://fixture.invalid/unkernel.wasm");
			export const kernelSmpUrl = new URL("https://mirror.invalid/release/unkernel-smp.wasm.gz"), glUrl = null, vkShaderUrl = null;
			export const opfsBlocker = () => "host-only test";
			export const webCpuBlocker = () => "host-only test";
		`) };
		return next(specifier, context);
	},
});
const { DATA_SIZE_DEFAULT, dataSizeCap, dataSizeRange, parseDataSize, readConfig, saveSettings, loadSettings } = await import("../web/src/config.ts");
hooks.deregister();
globalThis.crossOriginIsolated = false;
const storage = new Map();
globalThis.localStorage = {
	getItem: (key) => storage.get(key) ?? null,
	setItem: (key, value) => storage.set(key, String(value)),
};

test("custom disk sizes share the URL's whole-GiB parser without defaulting an incomplete edit", () => {
	for (const size of [4, 7, 12, 65, 257, 1024]) assert.equal(parseDataSize(String(size)), size);
	assert.equal(parseDataSize("0012"), 12);
	for (const text of [null, "", "-", "+", "3", "1025", "4.5", "4e1", "0x10", " 12 ", "NaN", "Infinity"])
		assert.equal(parseDataSize(text), undefined, String(text));
});

test("custom choices obey known quota, saved size and the supported upper limit", () => {
	const GiB = 1073741824;
	const cap = (quota, have = 0) => dataSizeCap(quota === undefined ? undefined : { quota }, 0, have);
	assert.equal(cap(undefined), Infinity);
	assert.equal(cap(2 * GiB), DATA_SIZE_DEFAULT);
	assert.equal(cap(12.75 * GiB), 12);
	assert.equal(parseDataSize("12", 4, cap(12.75 * GiB)), 12);
	assert.equal(parseDataSize("13", 4, cap(12.75 * GiB)), undefined);
	assert.equal(cap(8 * GiB, 20), 20, "a reduced quota cannot shrink a saved disk");
	assert.equal(parseDataSize("20", 20, cap(8 * GiB, 20)), 20);
	assert.equal(parseDataSize("19", 20, cap(8 * GiB, 20)), undefined);
	assert.equal(parseDataSize("21", 20, cap(8 * GiB, 20)), undefined);
	assert.equal(parseDataSize("1025", 4, Infinity), undefined);
	assert.equal(parseDataSize("1024", 2048, 2048), undefined);
});

test("whole-GiB choices cannot shrink fractional imports or round their quota up", () => {
	const GiB = 1073741824;
	const cap = (quota, have = 0) => dataSizeCap(quota === undefined ? undefined : { quota }, 0, have);
	const range = (quota, have) => dataSizeRange(cap(quota === undefined ? undefined : quota * GiB, have), have);
	assert.deepEqual(range(undefined, 0), { min: 4, max: 1024 });
	assert.deepEqual(range(20, 7.5), { min: 8, max: 20 });
	assert.deepEqual(range(undefined, 7.5), { min: 8, max: 1024 });
	const tight = range(7.75, 7.5);
	assert.deepEqual(tight, { min: 8, max: 7 }, "there is no whole-GiB growth step within the quota");
	for (const text of ["7", "7.5", "8"]) assert.equal(parseDataSize(text, tight.min, tight.max), undefined);
	assert.deepEqual(range(6, 7.5), tight, "a reduced quota preserves the saved size without enabling growth");
	assert.deepEqual(range(6, 8), { min: 8, max: 8 }, "an existing whole-GiB disk can be kept");
	assert.deepEqual(range(20, 1024 + 4096 / GiB), { min: 1025, max: 1024 });
	assert.deepEqual(range(undefined, 1024 + 4096 / GiB), { min: 1025, max: 1024 });
	assert.deepEqual(range(1024, 1024), { min: 1024, max: 1024 });
});

test("custom size persists and URL overrides retain the existing defaults and off behavior", () => {
	const config = readConfig("?datasize=7", {});
	assert.equal(config.kernelUrl, "/unkernel.wasm");
	assert.equal(config.kernelSmpUrl, "https://mirror.invalid/release/unkernel-smp.wasm.gz");
	storage.clear();
	assert.equal(saveSettings({ datasize: "12", data: "0" }), true);
	assert.deepEqual(loadSettings(), { datasize: "12", data: "0" });
	const saved = readConfig("", loadSettings());
	assert.equal(saved.dataSizeGiB, 12);
	assert.equal(saved.data, false);
	const url = new URL("https://fixture.invalid/?datasize=257&data=1");
	const override = readConfig(url.search, loadSettings());
	assert.equal(override.dataSizeGiB, 257);
	assert.equal(override.data, true);
	for (const text of ["", "-7", "+7", "7junk", "3", "1025", "4.5", "4e1"])
		assert.equal(readConfig("?datasize=" + encodeURIComponent(text), {}).dataSizeGiB, DATA_SIZE_DEFAULT);
	assert.equal(readConfig("", {}).dataSizeGiB, DATA_SIZE_DEFAULT);
});

test("a compatible Wisp relay can forward UDP by default and honor an explicit opt-out", () => {
	assert.equal(readConfig("", {}).udp, true);
	assert.equal(readConfig("?udp=0", {}).udp, false);
	assert.equal(readConfig("?udp=1", { udp: "0" }).udp, true);
});
