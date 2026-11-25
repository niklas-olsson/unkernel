// SPDX-License-Identifier: MIT
// Copyright (C) 2026 the unkernel contributors

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import chromium from "../src/apps/browsers/chromium.ts";
import discord from "../src/apps/desktop/discord.ts";

test("only the Chromium tile forwards the host appearance at launch", () => {
	const names = ["innerWidth", "matchMedia"] as const;
	const original = new Map(names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
	let dark = false;
	try {
		Object.defineProperty(globalThis, "innerWidth", { configurable: true, value: 1024 });
		Object.defineProperty(globalThis, "matchMedia", {
			configurable: true,
			value(query: string) {
				assert.equal(query, "(prefers-color-scheme: dark)");
				return { matches: dark };
			},
		});
		assert.match(chromium.commands[0]!, /^KW_CHROMIUM_APPEARANCE=light dbus-run-session -- chromium /);
		dark = true;
		assert.match(chromium.commands[0]!, /^KW_CHROMIUM_APPEARANCE=dark dbus-run-session -- chromium /);
		assert.doesNotMatch(discord.commands[0]!, /KW_CHROMIUM_APPEARANCE/);
	} finally {
		for (const name of names) {
			const descriptor = original.get(name);
			if (descriptor) Object.defineProperty(globalThis, name, descriptor);
			else Reflect.deleteProperty(globalThis, name);
		}
	}
});

const wrapper = fileURLToPath(new URL("../../guest/base/rootfs/etc/chromium.d/kw-wayland", import.meta.url));
const lightConfig = "/usr/lib/kw/chromium-light";

function chromiumEnv(appearance: string, wayland = true, configDirs = "/etc/other-config"): string[] {
	return execFileSync("/bin/sh", [
		"-c",
		'. "$1"; printf "%s\n" "$CHROMIUM_FLAGS" "${XDG_CONFIG_DIRS:-}" "$XDG_CONFIG_HOME"',
		"sh",
		wrapper,
	], {
		encoding: "utf8",
		env: {
			PATH: "/usr/bin:/bin",
			DISPLAY: ":99",
			WAYLAND_DISPLAY: wayland ? "wayland-test" : "",
			KW_CHROMIUM_APPEARANCE: appearance,
			CHROMIUM_FLAGS: "--existing-flag",
			XDG_CONFIG_DIRS: configDirs,
			XDG_CONFIG_HOME: "/home/test/.config",
		},
	}).trimEnd().split("\n");
}

test("Chromium uses a per-app GTK system directory in a light Wayland session", () => {
	assert.deepEqual(chromiumEnv("light"), [
		"--existing-flag --ozone-platform=wayland",
		`/etc/other-config:${lightConfig}`,
		"/home/test/.config",
	]);
	assert.equal(chromiumEnv("light", true, "")[1], `/etc/xdg:${lightConfig}`);
	assert.deepEqual(chromiumEnv("dark"), [
		"--existing-flag --ozone-platform=wayland",
		"/etc/other-config",
		"/home/test/.config",
	]);
});

test("plain Debian Chromium retains its Wayland and X11 session defaults", () => {
	assert.equal(chromiumEnv("")[0], "--existing-flag --ozone-platform=wayland --force-dark-mode");
	assert.equal(chromiumEnv("unexpected")[0], "--existing-flag --ozone-platform=wayland --force-dark-mode");
	assert.deepEqual(chromiumEnv("light", false), [
		"--existing-flag",
		"/etc/other-config",
		"/home/test/.config",
	]);
});
