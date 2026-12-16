// js/c3api.js
//
// Compile and run C3 programs in the browser.
//
//   import { loadC3 } from './js/c3api.js';
//   const c3 = await loadC3();
//   const res = await c3.run('import std::io; fn void main() { io::printn("hi"); }');
//   // res.compile: { ok, stdout, stderr, error, wasmSize }
//   // res.run:     { stdout, stderr, exitCode, error } or null if compilation failed
//
// Each run compiles in a fresh worker and executes in a fresh iframe that is
// removed when the program ends. Graphics show in `options.container`.

import { parseAssetDirectives, fetchAssets, writeVfsFile } from './assets.js';
import { createProgramIframe, destroyProgramIframe } from './program-iframe.js';

let loading = null;

// Downloads and compiles the compiler once; later calls share the result.
export function loadC3() {
	if (!loading) {
		loading = loadCompiler().catch(err => { loading = null; throw err; });
	}
	return loading;
}

async function fetchOk(path) {
	const res = await fetch(new URL(path, import.meta.url));
	if (!res.ok) throw new Error(`Failed to fetch ${path} (${res.status})`);
	return res;
}

async function loadCompiler() {
	const [wasmModule, c3cJs, c3cData, workerJs] = await Promise.all([
		fetchOk('../build/c3c.wasm').then(r => r.arrayBuffer()).then(b => WebAssembly.compile(b)),
		fetchOk('../build/c3c.js').then(r => r.text()),
		fetchOk('../build/c3c.data').then(r => r.arrayBuffer()),
		fetchOk('../c3-worker.js').then(r => r.text()),
	]);
	const workerUrl = URL.createObjectURL(new Blob([workerJs], { type: 'application/javascript' }));
	return new C3({ wasmModule, c3cJs, c3cData, workerUrl });
}

function abortError(signal) {
	return signal.reason ?? new DOMException('Aborted', 'AbortError');
}

class C3 {
	#init;
	#workerUrl;

	constructor({ wasmModule, c3cJs, c3cData, workerUrl }) {
		this.#init = { type: 'init_module', wasmModule, c3cJs, c3cData };
		this.#workerUrl = workerUrl;
	}

	// Low-level: starts a compiler worker, sends `message` once it is ready and
	// passes every worker message to `onMessage`. Returns a function that stops
	// the worker. The message protocol is defined by c3-worker.js.
	task(message, onMessage) {
		const worker = new Worker(this.#workerUrl);
		worker.onerror = (err) => {
			worker.terminate();
			onMessage({ type: 'failed', error: `Compiler worker crashed: ${err.message || 'unknown error'}` });
		};
		worker.onmessage = (e) => {
			if (e.data.type === 'ready') worker.postMessage(message);
			else onMessage(e.data);
		};
		worker.postMessage(this.#init);
		return () => worker.terminate();
	}

	// Resolves to the `c3c --version` text.
	version() {
		return new Promise((resolve, reject) => {
			const stop = this.task({ type: 'version' }, (msg) => {
				stop();
				if (msg.type === 'version_info') resolve(msg.text.trim());
				else reject(new Error(msg.error || 'Version query failed'));
			});
		});
	}

	// Compiles `source` and, if that succeeds, runs it.
	//   flags:            extra c3c flags, e.g. "-O1"
	//   container:        element that receives the program's canvas; without
	//                     it the program runs in a hidden iframe
	//   onStatus:         (text) on progress: asset downloads, compiling, running
	//   onCompilerOutput: (text, isStderr) as the compiler prints
	//   onCompiled:       (compile) when compilation ends, before the program starts
	//   onCanvas:         () when the program opens a window
	//   onOutput:         (text, isStderr) as the program prints
	//   signal:           AbortSignal; stops downloads, compiler or program and
	//                     rejects with its reason
	// `// @asset: <url> -> <path>` lines in the source are downloaded and written
	// to the compiler's and the program's file system.
	// Resolves when the program returns or calls exit(); a program that keeps a
	// main loop running resolves only when it exits or is aborted.
	async run(source, options = {}) {
		const { signal } = options;
		signal?.throwIfAborted();

		const { onStatus } = options;
		const assets = await fetchAssets(parseAssetDirectives(source), onStatus, signal);
		onStatus?.('Compiling...');
		const compile = await this.#compile(source, assets, options);
		options.onCompiled?.(compile);
		if (!compile.ok) return { compile, run: null };

		onStatus?.('Running');
		const run = await this.#execute(compile.wasm, assets, options);
		delete compile.wasm;
		return { compile, run };
	}

	#compile(source, assets, { flags = '', onCompilerOutput, signal }) {
		signal?.throwIfAborted();
		return new Promise((resolve, reject) => {
			const out = { stdout: '', stderr: '' };
			const onAbort = () => { stop(); reject(abortError(signal)); };
			const finish = (result) => {
				stop();
				signal?.removeEventListener('abort', onAbort);
				resolve({ ...result, stdout: out.stdout, stderr: out.stderr });
			};
			const stop = this.task({ type: 'compile', source, extraFlags: flags, assets }, (msg) => {
				if (msg.type === 'stdout' || msg.type === 'stderr') {
					out[msg.type] += msg.text;
					onCompilerOutput?.(msg.text, msg.type === 'stderr');
				} else if (msg.type === 'compiled') {
					finish({ ok: true, error: null, wasm: msg.wasm, wasmSize: msg.wasm.byteLength });
				} else if (msg.type === 'failed') {
					finish({ ok: false, error: msg.error, wasmSize: 0 });
				}
			});
			signal?.addEventListener('abort', onAbort, { once: true });
		});
	}

	async #execute(wasm, assets, { container, onCanvas, onOutput, signal }) {
		signal?.throwIfAborted();
		const iframe = await createProgramIframe(container, onCanvas);
		const out = { stdout: '', stderr: '' };
		const print = (text, isStderr) => {
			out[isStderr ? 'stderr' : 'stdout'] += text;
			onOutput?.(text, isStderr);
		};

		return new Promise((resolve, reject) => {
			let done = false;
			const settle = () => {
				done = true;
				signal?.removeEventListener('abort', onAbort);
				destroyProgramIframe(iframe);
			};
			const onAbort = () => { if (!done) { settle(); reject(abortError(signal)); } };
			const finish = (exitCode, error = null) => {
				if (done) return;
				settle();
				resolve({ ...out, exitCode, error });
			};
			signal?.addEventListener('abort', onAbort, { once: true });
			if (signal?.aborted) return onAbort();

			// An uncaught error in the iframe (e.g. a trap in a main-loop frame) ends the program.
			const win = iframe.contentWindow;
			win.addEventListener('error', (e) => finish(null, String(e.error ?? e.message)));
			win.addEventListener('unhandledrejection', (e) => finish(null, String(e.reason)));

			// The process exit sequence, on return from main or exit(): atexit handlers
			// and finalizers, then stdio flush, then the runtime's line buffers.
			let exiting = false;
			const exitProcess = (code) => {
				if (exiting) return;
				exiting = true;
				let error = null;
				try {
					module.wasmExports.__funcs_on_exit();
					module.wasmExports.__stdio_exit();
				} catch (err) {
					// exit() inside a handler sets the exit code; anything else is an error.
					if (err?.name === 'ExitStatus') code = err.status;
					else error = String(err);
				}
				module.FS.quit();
				finish(error ? null : code, error);
			};

			// The runtime uses this object as its Module.
			const module = {
				wasmBinary: wasm,
				canvas: win.document.getElementById('canvas'),
				print: (t) => print(t + '\n', false),
				printErr: (t) => print(t + '\n', true),
				onExit: exitProcess,
				noInitialRun: true,
			};
			win.C3EmscriptenRuntime(module).then((instance) => {
				if (done) return;
				for (const asset of assets) writeVfsFile(instance.FS, asset.path, asset.data);
				const main = instance.wasmExports?.main || instance.wasmExports?.['__main_argc_argv'];
				if (!main) return finish(null, 'Program has no main function');
				try {
					exitProcess(main(0, 0));
				} catch (err) {
					// "unwind": main handed control to a main loop; the program keeps running.
					// ExitStatus: exit() was called; onExit already ran exitProcess.
					if (err === 'unwind' || err?.name === 'ExitStatus') return;
					finish(null, String(err));
				}
			}, (err) => finish(null, String(err)));
		});
	}
}
