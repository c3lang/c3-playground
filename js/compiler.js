// js/compiler.js
//
// Playground compiler services on top of c3api.js: version, docgen and stdlib
// files. Background tasks (version, docgen) run one at a time and yield to
// compiles.

import { loadC3 } from './c3api.js';

let c3 = null;
let compiling = false;
let stopBackground = null;
let docsIframePatchJs = "";

let docDbSymbols = [];
let docgenTimeout = null;

let stdlibDocHtml = null; // cached docs.html HTML string, populated once on startup
let stdlibDocgenStarted = false;

export function getDocDbSymbols() {
	return docDbSymbols;
}

export function getDocsIframePatchJs() {
	return docsIframePatchJs;
}

export function getC3() {
	return c3;
}

export async function preloadCompilerAssets(onStatusChange) {
	if (onStatusChange) onStatusChange("Downloading files...", "");

	const patchPromise = fetch(new URL('./docs-iframe-patch.js', import.meta.url))
		.then(r => { if (!r.ok) throw new Error('Failed to fetch js/docs-iframe-patch.js'); return r.text(); })
		.then(t => { docsIframePatchJs = t; });

	[c3] = await Promise.all([loadC3(), patchPromise]);
}

function cancelBackground() {
	if (stopBackground) {
		stopBackground();
		stopBackground = null;
	}
}

// Marks a compile as running: background tasks stop and none start until it ends.
export function setCompiling(value) {
	compiling = value;
	if (value) cancelBackground();
}

// Runs a background task, replacing the running one. Skipped during a compile.
function runBackground(message, onResult) {
	if (compiling) return;
	cancelBackground();
	const stop = c3.task(message, (msg) => {
		if (msg.type === 'stdout' || msg.type === 'stderr') return;
		stop();
		if (stopBackground === stop) stopBackground = null;
		onResult(msg);
	});
	stopBackground = stop;
}

export function queryCompilerVersion(onVersionLoaded) {
	runBackground({ type: 'version' }, (msg) => {
		if (msg.type === "version_info" && onVersionLoaded) onVersionLoaded(msg.text.trim());
	});
}

// Run c3c docgen (HTML output) once in a background worker and cache the result.
export function triggerStdlibDocgenHtml() {
	if (stdlibDocgenStarted) return;
	stdlibDocgenStarted = true;

	const stop = c3.task({ type: 'docgen_html', source: '' }, (msg) => {
		if (msg.type === 'docgen_html_ready') {
			stdlibDocHtml = msg.html;
			console.log(`[Compiler] stdlib docs.html cached (${(stdlibDocHtml.length / 1024).toFixed(0)} KB)`);
			stop();
		} else if (msg.type === 'docgen_html_failed' || msg.type === 'failed') {
			console.warn('[Compiler] stdlib docgen failed - go-to-def will fall back to website');
			stop();
		}
	});
}

// Read a stdlib source file from a short-lived worker's VFS (c3c.data unpacked).
export function readStdlibFile(path, callback) {
	const stop = c3.task({ type: 'read_file', path }, (msg) => {
		if (msg.type === 'file_content') {
			stop();
			callback(msg.content, msg.error);
		} else if (msg.type === 'failed') {
			stop();
			callback(null, msg.error);
		}
	});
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
	runBackground({ type: "docgen", source: codeValue }, (msg) => {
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