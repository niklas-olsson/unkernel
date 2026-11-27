// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Kernel patches (.agents/js.md, CPU threads): kernel/tools/kwdiff.mjs
// makes them, js/core/kpatch.ts applies them. Synthetic data always; the
// real UP and SMP kernels when given (byte-identical result, remapped and
// not, and the bundle path of bundle.mjs --smp):
//
//   node --test test/kpatch.test.ts
//   KPATCH_UP=up/vmlinux32.wasm KPATCH_SMP=smp/vmlinux32.wasm node --test test/kpatch.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createHash } from "node:crypto";
import { Reader, applyKernelPatch, kernelPatchInfo, smpKernelFromBundle } from "../js/core/kpatch.ts";
// @ts-expect-error: a build tool in plain JavaScript, without types
import { makePatch } from "../kernel/tools/kwdiff.mjs";
// @ts-expect-error: a build tool in plain JavaScript, without types
import { bundle } from "../kernel/tools/bundle.mjs";

function rand(n: number, seed: number): Uint8Array {
	const out = new Uint8Array(n);
	let x = seed >>> 0 || 1;
	for (let i = 0; i < n; i++) {
		x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
		out[i] = x & 0xff;
	}
	return out;
}

test("byte patch: edits, inserts, deletes and moved blocks round-trip", async () => {
	const base = rand(200_000, 7);
	const parts = [base.subarray(50_000, 90_000), rand(3000, 9), base.subarray(0, 50_000), base.subarray(120_000)];
	const target = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let o = 0;
	for (const p of parts) { target.set(p, o); o += p.length; }
	for (let i = 0; i < target.length; i += 997) target[i] = (target[i]! + 3) & 0xff;
	const { patch } = makePatch(base, target);
	assert.ok(patch.length < target.length / 4, `patch ${patch.length} bytes`);
	const info = kernelPatchInfo(patch);
	assert.equal(info.baseLength, base.length);
	assert.equal(info.targetLength, target.length);
	assert.deepEqual(await applyKernelPatch(base, patch), target);
	await assert.rejects(applyKernelPatch(base.subarray(1), patch), /the base is/);
	const wrong = base.slice();
	wrong[5]! ^= 1;
	await assert.rejects(applyKernelPatch(wrong, patch), /not the one/);
});

/** A custom section (id 0): name, then payload. */
function custom(name: string, payload: Uint8Array): Uint8Array {
	const uleb = (n: number) => { const o: number[] = []; do { let b = n & 0x7f; n = Math.floor(n / 128); if (n) b |= 0x80; o.push(b); } while (n); return o; };
	const nm = new TextEncoder().encode(name);
	const body = [...uleb(nm.length), ...nm, ...payload];
	return Uint8Array.from([0, ...uleb(body.length), ...body]);
}
const cat = (...p: Uint8Array[]) => new Uint8Array(Buffer.concat(p));

test("a bundle whose patch does not match its kernel: smpKernelFromBundle and loadKernelModule({ smp }) refuse it", async () => {
	// A module (only custom sections, which are part of the kernel unless they are unkernel.*) and a patch to another.
	const header = Uint8Array.of(0, 0x61, 0x73, 0x6d, 1, 0, 0, 0);
	const base = cat(header, custom("kernel", rand(50_000, 11)));
	const target = cat(header, custom("kernel", rand(60_000, 12)));
	const { patch } = makePatch(base, target);
	const initrd = custom("unkernel.initrd", rand(100, 13));
	const good = cat(base, initrd, custom("unkernel.kernel.smp.kwpatch", patch));
	const out = await smpKernelFromBundle(good);
	assert.ok(out && Buffer.compare(Buffer.from(out), Buffer.from(cat(target, initrd))) === 0);
	// Same length, one byte changed (another build of the kernel): the base hash.
	const changed = good.slice();
	changed[header.length + 20]! ^= 1;
	await assert.rejects(smpKernelFromBundle(changed), /the base module is not the one the patch was made for/);
	// Another length (a kernel with one more section): the base length.
	const longer = cat(base, custom("extra", rand(10, 14)), initrd, custom("unkernel.kernel.smp.kwpatch", patch));
	await assert.rejects(smpKernelFromBundle(longer), /the base is \d+ bytes, the patch wants \d+/);
	// A corrupt patch whose result is wrong: the result hash.
	const p2 = patch.slice();
	p2[p2.length - 1]! ^= 1;
	await assert.rejects(smpKernelFromBundle(cat(base, initrd, custom("unkernel.kernel.smp.kwpatch", p2))), /the result does not match/);
	// The SDK's loader turns it into a BootError at the compile stage (the CLI prints it and exits 1).
	const { loadKernelModule, BootError } = await import("../js/core/load.ts");
	await assert.rejects(loadKernelModule(changed, { smp: true }), (e: unknown) =>
		e instanceof BootError && e.stage === "compile" && /Deriving the SMP kernel from the bundle failed: kernel patch: the base module/.test(e.message));
});

const up = process.env.KPATCH_UP, smp = process.env.KPATCH_SMP;
test("real kernels: UP -> SMP and SMP -> UP, remapped, byte-identical", { skip: !(up && smp) && "KPATCH_UP and KPATCH_SMP not set" }, async () => {
	const a = new Uint8Array(fs.readFileSync(up!)), b = new Uint8Array(fs.readFileSync(smp!));
	for (const [x, y] of [[a, b], [b, a]] as const) {
		const { patch } = makePatch(x, y, { remap: true });
		assert.ok(kernelPatchInfo(patch).remap);
		assert.ok(Buffer.compare(Buffer.from(await applyKernelPatch(x, patch)), Buffer.from(y)) === 0);
	}
});

test("bundle.mjs --smp: the loader's SMP kernel is the SMP build plus the bundle's sections", { skip: !(up && smp) && "KPATCH_UP and KPATCH_SMP not set" }, async () => {
	const a = fs.readFileSync(up!), b = fs.readFileSync(smp!);
	const initrd = rand(1000, 3);
	const { bytes } = bundle(a, initrd, { cmdline: "console=hvc0", gzip: false, smp: b });
	const out = await smpKernelFromBundle(new Uint8Array(bytes));
	assert.ok(out);
	assert.ok(Buffer.compare(Buffer.from(out.subarray(0, b.length)), b) === 0);
	const m = await WebAssembly.compile(out as Uint8Array<ArrayBuffer>);
	assert.deepEqual(new Uint8Array(WebAssembly.Module.customSections(m, "unkernel.initrd")[0]!), initrd);
	assert.equal(new TextDecoder().decode(WebAssembly.Module.customSections(m, "unkernel.cmdline")[0]!), "console=hvc0");
	assert.equal(WebAssembly.Module.customSections(m, "unkernel.kernel.smp.kwpatch").length, 0);
	assert.ok(WebAssembly.Module.imports(m).some((i) => i.name === "wasm_cpu_start"));
	// No patch: undefined (the loader then uses the bundle as it is).
	assert.equal(await smpKernelFromBundle(new Uint8Array(bundle(a, initrd, { gzip: false }).bytes)), undefined);
});

test("bundle.mjs --smp: refuses kernels that are not the UP and SMP builds of one tree, and reuses a cached patch", { skip: !(up && smp) && "KPATCH_UP and KPATCH_SMP not set" }, async () => {
	// @ts-expect-error: a build tool in plain JavaScript, without types
	const { smpPairError, kernelInfo } = await import("../kernel/tools/bundle.mjs");
	const a = fs.readFileSync(up!), b = fs.readFileSync(smp!);
	const initrd = rand(1000, 3);
	assert.equal(smpPairError(a, b), undefined);
	const ia = kernelInfo(a), ib = kernelInfo(b);
	assert.ok(!ia.smp && ib.smp && ia.abi === ib.abi && typeof ia.abi === "number");
	assert.match(smpPairError(a, a), /banner must not say SMP/);
	assert.match(smpPairError(b, b), /banner must not say SMP/);
	// Another build of the tree: the banner's build id differs.
	const other = Buffer.from(b);
	const at = other.lastIndexOf(") #") + 3;
	other[at] = other[at] === 0x30 ? 0x31 : 0x30;
	assert.match(smpPairError(a, other), /not two builds of the same tree/);
	assert.throws(() => bundle(a, initrd, { gzip: false, smp: other }), /bundle --smp: the kernels are not two builds/);
	// --smp-optional: a warning, and the bundle without the patch.
	const skipped = bundle(a, initrd, { gzip: false, smp: other, smpOptional: true });
	assert.match(skipped.smpSkipped, /not two builds/);
	assert.equal(skipped.smpPatchBytes, 0);
	assert.equal(await smpKernelFromBundle(new Uint8Array(skipped.bytes)), undefined);
	// --smp-patch: a patch made from these two kernels is reused as it is; any other is not.
	const first = bundle(a, initrd, { gzip: false, smp: b });
	assert.equal(first.smpPatchReused, false);
	const again = bundle(a, initrd, { gzip: false, smp: b, smpPatch: first.smpPatch });
	assert.equal(again.smpPatchReused, true);
	assert.ok(Buffer.compare(again.bytes, first.bytes) === 0);
	const stale = Buffer.from(first.smpPatch);
	stale[60]! ^= 1; // inside the target's SHA-256
	assert.equal(bundle(a, initrd, { gzip: false, smp: b, smpPatch: stale }).smpPatchReused, false);
});

// Independent KWP1 fixtures: declared runs, with a flat output oracle.
type Control = [add: number, copy: number, seek: number];
type Run = [zeros: number, literal: number[]];
const bytes = (...parts: Array<Uint8Array | number[]>) => new Uint8Array(Buffer.concat(parts.map((p) => Buffer.from(p))));
const sha = (data: Uint8Array) => new Uint8Array(createHash("sha256").update(data).digest());
function uleb(value: number): number[] {
	const out: number[] = [];
	do { const low = value % 128; value = Math.floor(value / 128); out.push(low | (value ? 128 : 0)); } while (value);
	return out;
}
const zig = (value: number) => uleb(value < 0 ? -2 * value - 1 : 2 * value);
function patch(base: Uint8Array, target: Uint8Array, controls: Control[], difference: Uint8Array, extra: Uint8Array = new Uint8Array(),
	opts: { flags?: number; remap?: Uint8Array; baseLength?: number; baseHash?: Uint8Array; targetHash?: Uint8Array } = {}) {
	const header = bytes([75, 87, 80, 49], uleb(opts.flags ?? 0), uleb(opts.baseLength ?? base.length), uleb(target.length),
		opts.baseHash ?? sha(base), opts.targetHash ?? sha(target), opts.remap ?? new Uint8Array());
	const ctrl = bytes(uleb(controls.length), ...controls.map(([add, copy, seek]) => bytes(uleb(add), uleb(copy), zig(seek))));
	return { header, data: bytes(header, ctrl, difference, extra) };
}
function runs(pairs: Run[]) {
	return {
		encoded: bytes(...pairs.map(([zeros, literal]) => bytes(uleb(zeros), uleb(literal.length), literal))),
		flat: bytes(...pairs.map(([zeros, literal]) => bytes(new Uint8Array(zeros), literal))),
	};
}
/** A flat, uncompressed fixture oracle. It does not parse KWP1 or its runs. */
function target(base: Uint8Array, controls: Control[], difference: Uint8Array, extra: Uint8Array): Uint8Array {
	const out: number[] = [];
	let old = 0, dp = 0, ep = 0;
	for (const [add, copy, seek] of controls) {
		assert.ok(old >= 0 && old + add <= base.length);
		for (let i = 0; i < add; i++) out.push((base[old + i]! + difference[dp++]!) & 255);
		for (let i = 0; i < copy; i++) out.push(extra[ep++]!);
		old += add + seek;
	}
	assert.equal(dp, difference.length);
	assert.equal(ep, extra.length);
	return Uint8Array.from(out);
}
async function roundtrip(base: Uint8Array, controls: Control[], pairs: Run[], extra: Uint8Array) {
	const difference = runs(pairs), expected = target(base, controls, difference.flat, extra);
	const encoded = patch(base, expected, controls, difference.encoded, extra).data;
	// Exercise nonzero byte offsets without giving the patcher unrelated prefix/suffix bytes.
	const sourceBacking = bytes([99, 98], base, [97]), patchBacking = bytes([96], encoded, [95, 94]);
	const source = sourceBacking.subarray(2, -1), input = patchBacking.subarray(1, -2);
	const savedSource = sourceBacking.slice(), savedPatch = patchBacking.slice();
	assert.deepEqual(await applyKernelPatch(source, input), expected);
	assert.deepEqual(sourceBacking, savedSource);
	assert.deepEqual(patchBacking, savedPatch);
}

test("KWP1 difference runs span controls, extra copies and backward seeks", async () => {
	const base = Uint8Array.from({ length: 64 }, (_, i) => i * 7);
	const controls: Control[] = [[3, 2, 17], [0, 1, -15], [4, 0, 5], [2, 3, -12], [8, 0, 0]];
	// Both the first zero run and literal run cross control boundaries. The
	// literal contains zeros and byte sums wrap modulo256. A final zero run ends it.
	await roundtrip(base, controls, [[5, [255, 0, 3, 7, 0, 128, 16]], [5, []]], Uint8Array.of(10, 11, 12, 13, 14, 15));
	await roundtrip(base, [[2, 1, 9], [3, 1, -11], [1, 0, 0]], [[6, []]], Uint8Array.of(21, 22));
	await roundtrip(base, [[2, 0, 9], [3, 1, -11], [1, 0, 0]], [[0, [255, 0, 255, 1, 128, 2]]], Uint8Array.of(23));
	await roundtrip(base, [[2, 0, 9], [1, 1, 0]], [[0, []], [0, [3]], [0, []], [2, []]], Uint8Array.of(24));
});

test("KWP1 empty add stream, zero-add controls and empty target stay valid", async () => {
	const base = Uint8Array.of(1, 2, 3, 4);
	await roundtrip(base, [[0, 3, 4], [0, 1, -4], [0, 0, 0]], [], Uint8Array.of(0, 255, 128, 2));
	await roundtrip(base, [], [], new Uint8Array());
	await roundtrip(new Uint8Array(), [[0, 3, 0]], [], Uint8Array.of(1, 2, 3));
});

test("KWP1 seeded valid programs agree with the flat output oracle", async () => {
	let state = 0x43c01d;
	const random = () => { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return state >>> 0; };
	for (let sample = 0; sample < 64; sample++) {
		const base = Uint8Array.from({ length: 257 }, () => random() & 255);
		const controls: Control[] = [], extra: number[] = [];
		let old = 0, adds = 0;
		for (let i = 0; i < 17; i++) {
			const add = i % 4 === 0 ? 0 : random() % (Math.min(12, base.length - old) + 1);
			const copy = random() % 7, next = random() % (base.length + 1);
			controls.push([add, copy, next - (old + add)]);
			old = next; adds += add;
			for (let k = 0; k < copy; k++) extra.push(random() & 255);
		}
		const pairs: Run[] = [];
		while (adds) {
			const zero = random() % (Math.min(8, adds) + 1);
			let literal = random() % (Math.min(8, adds - zero) + 1);
			if (!zero && !literal) literal = 1;
			pairs.push([zero, Array.from({ length: literal }, () => random() & 255)]);
			adds -= zero + literal;
		}
		await roundtrip(base, controls, pairs, Uint8Array.from(extra));
	}
});

test("KWP1 still reads optional remap tables before controls and difference runs", async () => {
	// Legal Wasm containing just a custom section, so empty index maps leave it unchanged.
	const base = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0, 0, 3, 1, 120, 9);
	const expected = base.slice(); expected[expected.length - 1] = 17;
	const encoded = patch(base, expected, [[base.length, 0, 0]], runs([[base.length - 1, [8]]]).encoded,
		new Uint8Array(), { flags: 1, remap: Uint8Array.of(0, 0, 0, 0) }).data;
	assert.ok(WebAssembly.validate(base)); assert.ok(WebAssembly.validate(expected));
	assert.deepEqual(await applyKernelPatch(base, encoded), expected);
});

test("KWP1 retains base and result SHA verification and verify:false behavior", async () => {
	assert.ok(globalThis.crypto?.subtle, "this regression must exercise the default hash gates");
	const base = Uint8Array.from({ length: 32 }, (_, i) => i), expected = base.slice(0, 4);
	const good = patch(base, expected, [[4, 0, 0]], Uint8Array.of(4, 0)).data;
	const changed = base.slice(); changed[31]! ^= 1; // unused by the output, still covered by the full-base hash
	await assert.rejects(applyKernelPatch(changed, good), /kernel patch: the base module is not the one the patch was made for/);
	assert.deepEqual(await applyKernelPatch(changed, good, { verify: false }), expected);
	const wrongHash = sha(expected); wrongHash[0]! ^= 1;
	const corrupt = patch(base, expected, [[4, 0, 0]], Uint8Array.of(4, 0), new Uint8Array(), { targetHash: wrongHash }).data;
	await assert.rejects(applyKernelPatch(base, corrupt), /kernel patch: the result does not match the patch's hash/);
	assert.deepEqual(await applyKernelPatch(base, corrupt, { verify: false }), expected);
});

test("KWP1 preserves truncated stream, control errors and validation order", async () => {
	const base = Uint8Array.from({ length: 16 }, (_, i) => i + 1), expected = base.slice(0, 4);
	const good = patch(base, expected, [[4, 0, 0]], Uint8Array.of(4, 0));
	const badMagic = good.data.slice(); badMagic[3] = 48; // KWP0 is not a supported version
	const cases: Array<[string, Uint8Array, string]> = [
		["magic", badMagic, "kernel patch: not a KWP1 patch"],
		["short header", good.data.subarray(0, 3), "kernel patch: truncated"],
		["control count", bytes(good.header, [128]), "kernel patch: truncated"],
		["control fields", bytes(good.header, [1, 4]), "kernel patch: truncated"],
		["no difference pair", patch(base, expected, [[4, 0, 0]], new Uint8Array()).data, "kernel patch: truncated"],
		["missing literal length", patch(base, expected, [[4, 0, 0]], Uint8Array.of(4)).data, "kernel patch: truncated"],
		["oversized zero run before missing literal length", patch(base, expected, [[4, 0, 0]], Uint8Array.of(5)).data, "kernel patch: truncated"],
		["oversized zero run", patch(base, expected, [[4, 0, 0]], Uint8Array.of(5, 0)).data, "kernel patch: corrupt difference bytes"],
		["oversized literal run", patch(base, expected, [[4, 0, 0]], Uint8Array.of(0, 5)).data, "kernel patch: corrupt difference bytes"],
		["short literal payload", patch(base, expected, [[4, 0, 0]], Uint8Array.of(0, 4, 1, 2)).data, "kernel patch: truncated"],
		["output overflow", patch(base, expected.subarray(0, 3), [[4, 0, 0]], Uint8Array.of(4, 0)).data, "kernel patch: corrupt control"],
		["source overflow", patch(base, new Uint8Array(17), [[17, 0, 0]], Uint8Array.of(17, 0)).data, "kernel patch: corrupt control"],
		["negative source for zero-add control", patch(base, Uint8Array.of(9), [[0, 0, -1], [0, 1, 0]], new Uint8Array(), Uint8Array.of(9)).data, "kernel patch: corrupt control"],
		["source past end for zero-add control", patch(base, Uint8Array.of(9), [[0, 0, 17], [0, 1, 0]], new Uint8Array(), Uint8Array.of(9)).data, "kernel patch: corrupt control"],
		["short output", patch(base, new Uint8Array(5), [[4, 0, 0]], Uint8Array.of(4, 0)).data, "kernel patch: short output"],
		["difference validation precedes control validation", patch(base, new Uint8Array(17), [[17, 0, 0]], Uint8Array.of(17)).data, "kernel patch: truncated"],
		["base length precedes difference validation", patch(base, expected, [[4, 0, 0]], new Uint8Array(), new Uint8Array(), { baseLength: 17 }).data, "kernel patch: the base is 16 bytes, the patch wants 17"],
	];
	for (const [name, encoded, message] of cases) {
		const saved = encoded.slice();
		await assert.rejects(applyKernelPatch(base, encoded), (error: unknown) => error instanceof Error && error.message === message, name);
		assert.deepEqual(encoded, saved, name);
	}
	const changed = base.slice(); changed[15]! ^= 1;
	await assert.rejects(applyKernelPatch(changed, bytes(good.header, [128])), /the base module is not the one/);
});

test("KWP1 preserves existing extra-stream and unused-final-seek handling", async () => {
	const base = Uint8Array.of(10, 20, 30, 40);
	for (const seek of [-100, 100]) {
		const p = patch(base, base.subarray(0, 2), [[2, 0, seek]], Uint8Array.of(2, 0), Uint8Array.of(88, 99), { flags: 2 }).data;
		assert.deepEqual(await applyKernelPatch(base, p), base.subarray(0, 2));
	}
	// The legacy API checks the output's hash, not an exact extra-stream length.
	// Missing extra bytes remain zero in the initialized output, even with verification off.
	const zeroTail = Uint8Array.of(7, 0, 0);
	const accepted = patch(base, zeroTail, [[0, 3, 0]], new Uint8Array(), Uint8Array.of(7)).data;
	assert.deepEqual(await applyKernelPatch(base, accepted), zeroTail);
	const expected = Uint8Array.of(7, 8, 9);
	const truncated = patch(base, expected, [[0, 3, 0]], new Uint8Array(), Uint8Array.of(7)).data;
	await assert.rejects(applyKernelPatch(base, truncated), /the result does not match the patch's hash/);
	assert.deepEqual(await applyKernelPatch(base, truncated, { verify: false }), zeroTail);
});

test("Reader.skip checks bounds without creating discarded views", () => {
	const data = Uint8Array.of(99, 7, 8, 9, 98).subarray(1, 4), reader = new Reader(data);
	const subarray = data.subarray.bind(data);
	let views = 0;
	data.subarray = (start, end) => { views++; return subarray(start, end); };
	reader.skip(0);
	assert.equal(reader.p, 0);
	reader.skip(2);
	assert.equal(reader.p, 2);
	assert.equal(views, 0);
	assert.throws(() => reader.skip(2), { message: "kernel patch: truncated" });
	assert.equal(reader.p, 2, "a failed skip must not advance the cursor");
	const last = reader.take(1);
	assert.deepEqual([...last], [9]);
	assert.equal(last.buffer, data.buffer);
	assert.equal(last.byteOffset, data.byteOffset + 2);
	assert.equal(views, 1, "take still returns its ordinary input view");
	reader.skip(0);
	assert.equal(reader.p, 3);
	assert.throws(() => reader.skip(1), { message: "kernel patch: truncated" });
	assert.throws(() => reader.take(1), { message: "kernel patch: truncated" });
	assert.equal(reader.p, 3);
	assert.equal(views, 1);
	assert.deepEqual([...data], [7, 8, 9]);
	const empty = new Reader(new Uint8Array());
	empty.skip(0);
	assert.throws(() => empty.skip(1), { message: "kernel patch: truncated" });
	assert.equal(empty.p, 0);
});
