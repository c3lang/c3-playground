// js/program-iframe.js
//
// Hosts each program run in a fresh iframe holding the canvas and the
// Emscripten runtime. Destroying the iframe releases everything the run created.

const RUNTIME_URL = new URL('../build/emscripten_runtime.js', import.meta.url).href;

const IFRAME_DOC = `<!DOCTYPE html>
<html>
<head>
<style>
	html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; background: transparent; }
	.canvas-wrapper { display: flex; width: 100%; height: 100%; align-items: center; justify-content: center; overflow: hidden; }
	#canvas {
		background: #000; border: 1px solid #323544; image-rendering: auto; display: block;
		box-sizing: border-box; outline: none; user-select: none; -webkit-user-select: none;
	}
</style>
<script>
	// Track AudioContexts so they can be closed before the iframe is removed.
	window.__c3AudioContexts = new Set();
	(function () {
		var Orig = window.AudioContext || window.webkitAudioContext;
		if (!Orig) return;
		var Tracked = function (...args) {
			var ctx = new Orig(...args);
			window.__c3AudioContexts.add(ctx);
			return ctx;
		};
		Tracked.prototype = Orig.prototype;
		window.AudioContext = Tracked;
		if (window.webkitAudioContext) window.webkitAudioContext = Tracked;
	})();
	function resumeAudio() {
		window.__c3AudioContexts.forEach(function (ctx) {
			if (ctx.state === 'suspended') ctx.resume().catch(function () {});
		});
	}
	addEventListener('pointerdown', resumeAudio, { passive: true });
	addEventListener('keydown', resumeAudio, { passive: true });

	function fitCanvas() {
		var wrapper = document.querySelector('.canvas-wrapper');
		var canvas = document.getElementById('canvas');
		if (!wrapper || !canvas || !canvas.width || !canvas.height) return;
		var w = wrapper.clientWidth, h = wrapper.clientHeight;
		if (w <= 0 || h <= 0) return;
		var scale = Math.min(w / canvas.width, h / canvas.height);
		canvas.style.width = Math.max(1, Math.floor(canvas.width * scale)) + 'px';
		canvas.style.height = Math.max(1, Math.floor(canvas.height * scale)) + 'px';
	}

	// Called by the runtime (SetCanvasIdJs patch) when the program opens a window.
	globalThis.c3ShowCanvas = function () {
		var container = window.frameElement && window.frameElement.closest('#canvasContainer');
		if (container) container.style.display = 'block';
		fitCanvas();
	};
</script>
<script src="${RUNTIME_URL}"></script>
</head>
<body>
<div class="canvas-wrapper"><canvas id="canvas" class="emscripten" tabindex="0"></canvas></div>
<script>
	var canvas = document.getElementById('canvas');
	canvas.addEventListener('mousedown', function () { canvas.focus(); });
	canvas.addEventListener('contextmenu', function (e) { e.preventDefault(); });
	new ResizeObserver(fitCanvas).observe(document.querySelector('.canvas-wrapper'));
	new ResizeObserver(fitCanvas).observe(canvas);
</script>
</body>
</html>`;

let currentIframe = null;

// Replaces the current program iframe with a new one in `wrapper`.
// Resolves to the iframe once loaded, or null if it was destroyed meanwhile.
export function createProgramIframe(wrapper) {
	destroyProgramIframe();
	const iframe = document.createElement('iframe');
	iframe.className = 'program-iframe';
	iframe.title = 'Program output';
	// Lets the program go fullscreen.
	iframe.allow = 'fullscreen';
	currentIframe = iframe;
	const loaded = new Promise(resolve => {
		iframe.onload = () => resolve(currentIframe === iframe ? iframe : null);
	});
	iframe.srcdoc = IFRAME_DOC;
	wrapper.appendChild(iframe);
	return loaded;
}

export function destroyProgramIframe() {
	const iframe = currentIframe;
	if (!iframe) return;
	currentIframe = null;
	const contexts = iframe.contentWindow && iframe.contentWindow.__c3AudioContexts;
	if (contexts) {
		for (const ctx of contexts) {
			if (ctx.state !== 'closed') ctx.close().catch(() => {});
		}
	}
	iframe.remove();
}

export function focusProgramCanvas() {
	if (!currentIframe || !currentIframe.contentWindow) return;
	currentIframe.focus();
	currentIframe.contentWindow.document.getElementById('canvas').focus();
}
