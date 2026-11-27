// SPDX-License-Identifier: MIT
// Copyright (C) 2026 OpenAI
// Separate process: the baseline's unhandled writer error must be observable.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fetchDistro } from '../../js/node.ts';
const bytes = Buffer.alloc(131073, 7), sum = createHash('sha256').update(bytes).digest('hex');
const cacheDir = fs.mkdtempSync(path.join(tmpdir(), 'unkernel-write-error-'));
const server = createServer((req,res) => res.end(req.url === '/distros.json' ? JSON.stringify({ distros: [{name:'fixture', file:'fixture.erofs',size:bytes.length,sha256:sum}] }) : bytes));
await new Promise(r => server.listen(0,'127.0.0.1',r));
const releaseUrl = `http://127.0.0.1:${server.address().port}/`, opts = { local:false, releaseUrl, cacheDir };
const original = fs.createWriteStream;
fs.createWriteStream = (...args) => original(args[0], { ...args[1], fs: { ...fs, write(fd,b,o,l,p,cb) { setImmediate(() => cb(Object.assign(new Error('simulated disk full'), {code:'ENOSPC'}))); } } });
syncBuiltinESMExports();
try {
	const failed = await Promise.allSettled([fetchDistro('fixture',opts), fetchDistro('fixture',opts)]);
	for (const r of failed) { assert.equal(r.status, 'rejected'); assert.equal(r.reason.cause?.code, 'ENOSPC'); assert.equal(r.reason.offline, false); }
	fs.createWriteStream = original; syncBuiltinESMExports();
	const names = fs.readdirSync(cacheDir, { recursive:true }); assert.equal(names.some(n => n.includes('.part-') || n.endsWith('fixture.erofs')), false);
	const file = await fetchDistro('fixture', opts); assert.equal(createHash('sha256').update(fs.readFileSync(file)).digest('hex'),sum);
	console.log(JSON.stringify({rejected:true,clean:true,retry:true}));
} finally {
	fs.createWriteStream = original; syncBuiltinESMExports();
	server.closeAllConnections(); await new Promise(r=>server.close(r)); fs.rmSync(cacheDir,{recursive:true,force:true});
}
