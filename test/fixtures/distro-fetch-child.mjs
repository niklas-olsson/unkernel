// SPDX-License-Identifier: MIT
// Copyright (C) 2026 OpenAI
import fs from "node:fs";
import { createHash } from "node:crypto";
import { fetchDistro } from "../../js/node.ts";
const file = await fetchDistro("fixture", JSON.parse(process.argv[2]));
console.log(JSON.stringify({ sha256: createHash("sha256").update(fs.readFileSync(file)).digest("hex") }));
