// Tests the embed package (build/embed/) in headless Chrome: c3api.js loads
// the compiler, compiles in a worker and runs the program in an iframe.
// Usage: node test/test_embed.mjs [embed dir]   (CHROME selects the browser binary)

import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, normalize } from 'node:path';

const ROOT = process.argv[2] || join(import.meta.dirname, '..', 'build', 'embed');
const CHROME = process.env.CHROME || 'chromium';
const TIMEOUT_MS = 300_000;
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.wasm': 'application/wasm' };

const server = createServer((req, res) => {
	const path = join(ROOT, normalize(new URL(req.url, 'http://x').pathname));
	try {
		const body = readFileSync(path);
		res.writeHead(200, { 'Content-Type': TYPES[extname(path)] || 'application/octet-stream' });
		res.end(body);
	} catch {
		res.writeHead(404).end();
	}
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const profile = mkdtempSync(join(tmpdir(), 'c3-embed-test-'));
const chrome = spawn(CHROME, ['--headless=new', '--no-first-run', '--remote-debugging-port=0',
	`--user-data-dir=${profile}`, `${base}/example.html`], { stdio: 'ignore' });

function exit(code, message) {
	console[code ? 'error' : 'log'](message);
	chrome.kill();
	server.close();
	rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
	process.exit(code);
}
setTimeout(() => exit(1, '[FAIL] embed: timed out'), TIMEOUT_MS).unref();
chrome.on('error', (err) => exit(1, `[FAIL] embed: cannot start ${CHROME}: ${err.message}`));

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Chrome writes its debugging port to DevToolsActivePort.
let page;
for (let i = 0; !page; i++) {
	if (i === 100) exit(1, '[FAIL] embed: no Chrome debugging target');
	await sleep(200);
	try {
		const port = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0];
		const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
		page = targets.find(t => t.type === 'page' && t.url.startsWith(base));
	} catch { /* not up yet */ }
}

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise(r => ws.onopen = r);
const result = await new Promise((resolve) => {
	ws.onmessage = (e) => {
		const msg = JSON.parse(e.data);
		if (msg.id === 1) resolve(msg.result);
	};
	ws.send(JSON.stringify({
		id: 1, method: 'Runtime.evaluate', params: {
			awaitPromise: true, returnByValue: true, expression: `(async () => {
				const { loadC3 } = await import('./js/c3api.js');
				const c3 = await loadC3();
				return {
					hello: await c3.run('import std::io; fn void main() { io::printn("out"); io::eprintn("err"); }'),
					bad: await c3.run('fn void main() { int x = ; }'),
					// Exit sequence: finalizers run and unterminated output is flushed.
					exit: await c3.run('import std::io; fn void f() @finalizer { io::printf("world"); } fn int main() { io::printf("hello, "); return 3; }'),
				};
			})()`,
		},
	}));
});
ws.close();

if (result.exceptionDetails) {
	exit(1, `[FAIL] embed: ${result.exceptionDetails.exception?.description || result.exceptionDetails.text}`);
}
const { hello, bad, exit: ex } = result.result.value;
const checks = [
	['hello compiles', hello.compile.ok],
	['hello stdout', hello.run?.stdout === 'out\n'],
	['hello stderr', hello.run?.stderr === 'err\n'],
	['hello exit code', hello.run?.exitCode === 0],
	['syntax error fails', bad.compile.ok === false && bad.run === null],
	['syntax error reported', bad.compile.stderr.includes('error:')],
	['finalizer output flushed', ex.run?.stdout === 'hello, world\n'],
	['exit code from main', ex.run?.exitCode === 3],
];
const failed = checks.filter(([, ok]) => !ok).map(([name]) => name);
if (failed.length) exit(1, `[FAIL] embed: ${failed.join(', ')}\n${JSON.stringify({ hello, bad, exit: ex }, null, 1)}`);
exit(0, `[PASS] embed: ${checks.length} checks`);
