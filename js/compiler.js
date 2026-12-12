// js/compiler.js

let isAnyCompilerTaskRunning = false;
let activeWorker = null;
let activeTaskType = null;
let compilerWorkerBlobUrl = null;

let compiledCompilerModule = null;
let c3cJsText = "";
let c3cDataBuffer = null;
let c3WorkerJsText = "";
let docsIframePatchJs = "";

let docDbSymbols = [];
let docgenTimeout = null;

let stdlibDocHtml = null; // cached docs.html HTML string, populated once on startup
let stdlibDocgenStarted = false;

// VFS path -> { start, end } byte range inside c3cDataBuffer, from c3c.js's loadPackage() metadata.
let c3cDataFiles = null;

export function getDocDbSymbols() {
	return docDbSymbols;
}

export function getDocsIframePatchJs() {
	return docsIframePatchJs;
}

export async function preloadCompilerAssets(onStatusChange) {
	if (onStatusChange) onStatusChange("Downloading files...", "");

	const wasmPromise = fetch(new URL('../build/c3c.wasm', import.meta.url))
		.then(r => {
			if (!r.ok) throw new Error('Failed to fetch c3c.wasm');
			return r.arrayBuffer();
		})
		.then(b => WebAssembly.compile(b))
		.then(m => { compiledCompilerModule = m; });

	const jsPromise = fetch(new URL('../build/c3c.js', import.meta.url))
		.then(r => { if (!r.ok) throw new Error('Failed to fetch c3c.js'); return r.text(); })
		.then(t => { c3cJsText = t; c3cDataFiles = parseDataPackageIndex(t); });

	const dataPromise = fetch(new URL('../build/c3c.data', import.meta.url))
		.then(r => { if (!r.ok) throw new Error('Failed to fetch c3c.data'); return r.arrayBuffer(); })
		.then(b => { c3cDataBuffer = b; });

	const workerPromise = fetch(new URL('../c3-worker.js', import.meta.url))
		.then(r => { if (!r.ok) throw new Error('Failed to fetch c3-worker.js'); return r.text(); })
		.then(t => { c3WorkerJsText = t; });

	const patchPromise = fetch(new URL('./docs-iframe-patch.js', import.meta.url))
		.then(r => { if (!r.ok) throw new Error('Failed to fetch js/docs-iframe-patch.js'); return r.text(); })
		.then(t => { docsIframePatchJs = t; });

	await Promise.all([wasmPromise, jsPromise, dataPromise, workerPromise, patchPromise]);
}

// Emscripten's file packager embeds the c3c.data file index in c3c.js as
// loadPackage({"files": [{"filename", "start", "end"}, ...], ...}).
function parseDataPackageIndex(jsText) {
	const m = jsText.match(/loadPackage\((\{"files":.*?\})\);/);
	if (!m) throw new Error('c3c.js has no loadPackage() file index');
	const files = new Map();
	for (const f of JSON.parse(m[1]).files) files.set(f.filename, { start: f.start, end: f.end });
	return files;
}

function terminateActiveTask() {
	activeWorker.terminate();
	isAnyCompilerTaskRunning = false;
	activeWorker = null;
	activeTaskType = null;
}

// Stop a running compile; its callback receives nothing further.
export function cancelCompile() {
	if (activeWorker && activeTaskType === "compile") terminateActiveTask();
}

export function executeCompilerTask(taskType, sourceCode, onMessageCallback, extraFlags = '', setStatusCallback, assets = []) {
	if (isAnyCompilerTaskRunning) {
		// Background tasks yield to anything; a new compile replaces a running one.
		if (activeWorker && (activeTaskType === "docgen" || activeTaskType === "version" || taskType === "compile")) {
			terminateActiveTask();
		} else {
			return;
		}
	}

	isAnyCompilerTaskRunning = true;
	activeTaskType = taskType;

	if (taskType === "compile" && setStatusCallback) {
		setStatusCallback("Compiling...", "compiling");
	}

	if (!compilerWorkerBlobUrl) {
		const blob = new Blob([c3WorkerJsText], { type: 'application/javascript' });
		compilerWorkerBlobUrl = URL.createObjectURL(blob);
	}

	const tempWorker = new Worker(compilerWorkerBlobUrl);
	activeWorker = tempWorker;

	tempWorker.onerror = (err) => {
		tempWorker.terminate();
		isAnyCompilerTaskRunning = false;
		activeWorker = null;
		activeTaskType = null;
		if (taskType === "compile" && setStatusCallback) {
			setStatusCallback("Compiler Ready", "ready");
		}
		onMessageCallback({ type: 'failed', error: `Compiler worker crashed: ${err.message || 'unknown error'}` }, tempWorker);
	};

	tempWorker.onmessage = (e) => {
		const msg = e.data;

		if (msg.type === "ready") {
			tempWorker.postMessage({
				type: taskType,
				source: sourceCode,
				extraFlags: extraFlags,
				assets: assets
			});
			return;
		}

		if (taskType === "compile" && (msg.type === "stdout" || msg.type === "stderr")) {
			onMessageCallback(msg, tempWorker);
			return;
		}

		tempWorker.terminate();
		isAnyCompilerTaskRunning = false;
		activeWorker = null;
		activeTaskType = null;

		if (taskType === "compile" && setStatusCallback) {
			setStatusCallback("Compiler Ready", "ready");
		}

		onMessageCallback(msg, tempWorker);
	};

	tempWorker.postMessage({
		type: "init_module",
		wasmModule: compiledCompilerModule,
		c3cJs: c3cJsText,
		c3cData: c3cDataBuffer
	});
}

export function queryCompilerVersion(onVersionLoaded) {
	executeCompilerTask("version", "", (msg) => {
		if (msg.type === "version_info") {
			if (onVersionLoaded) onVersionLoaded(msg.text.trim());
		}
	});
}

// Run c3c docgen (HTML output) once in a background worker and cache the result.
export function triggerStdlibDocgenHtml() {
	if (stdlibDocgenStarted) return;
	stdlibDocgenStarted = true;

	// Reuse the same blob URL as regular compiler tasks
	if (!compilerWorkerBlobUrl) {
		const blob = new Blob([c3WorkerJsText], { type: 'application/javascript' });
		compilerWorkerBlobUrl = URL.createObjectURL(blob);
	}

	const worker = new Worker(compilerWorkerBlobUrl);

	worker.onerror = (err) => {
		console.error('[StdlibWorker] Error:', err);
		worker.terminate();
	};

	worker.onmessage = (e) => {
		const msg = e.data;
		if (msg.type === 'ready') {
			worker.postMessage({ type: 'docgen_html', source: '' });
		} else if (msg.type === 'docgen_html_ready') {
			stdlibDocHtml = msg.html;
			console.log(`[Compiler] stdlib docs.html cached (${(stdlibDocHtml.length / 1024).toFixed(0)} KB)`);
			worker.terminate();
		} else if (msg.type === 'docgen_html_failed') {
			console.warn('[Compiler] stdlib docgen failed - go-to-def will fall back to website');
			worker.terminate();
		}
	};

	worker.postMessage({
		type: 'init_module',
		wasmModule: compiledCompilerModule,
		c3cJs: c3cJsText,
		c3cData: c3cDataBuffer
	});
}

// Read a stdlib source file straight from c3c.data.
export function readStdlibFile(path, callback) {
	const range = c3cDataFiles.get(path);
	if (!range) {
		callback(null, `No such file in c3c.data: ${path}`);
		return;
	}
	const bytes = new Uint8Array(c3cDataBuffer, range.start, range.end - range.start);
	callback(new TextDecoder().decode(bytes), null);
}

// Open the cached stdlib docs modal anchored to the given symbol UID.
// Dispatches a custom event consumed by main.js to keep modal logic centralised.
export function openStdlibDoc(uid) {
	if (!stdlibDocHtml) {
		// Docs not ready yet - fall back to website
		window.open(`https://c3-lang.org/standard-library/docs.html#${uid}`, '_blank');
		return;
	}
	window.dispatchEvent(new CustomEvent('open-stdlib-doc', { detail: { html: stdlibDocHtml, uid } }));
}

export function triggerSilentDocgen(codeValue) {
	executeCompilerTask("docgen", codeValue, (msg) => {
		if (msg.type === "doc_db") {
			// Update symbols only on success, keep last good result on failure
			docDbSymbols = flattenDocgen(msg.db);
		}
	});
}

export function queueDocgenUpdate(codeValue) {
	clearTimeout(docgenTimeout);
	docgenTimeout = setTimeout(() => {
		triggerSilentDocgen(codeValue);
	}, 800);
}

function flattenDocgen(db) {
	const symbols = [];
	if (!db || !db.modules) return symbols;

	for (const [moduleName, mod] of Object.entries(db.modules)) {
		const categories = ['functions', 'macros', 'types', 'globals', 'methods', 'constants', 'variables'];
		for (const cat of categories) {
			if (Array.isArray(mod[cat])) {
				for (const item of mod[cat]) {
					symbols.push({ ...item, module: moduleName, category: cat });
				}
			}
		}
	}
	return symbols;
}