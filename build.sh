#!/usr/bin/env bash
set -euo pipefail

BUILD_TYPE="${1:-Debug}"
LLVM_TAG="${2:-latest}"

# Paths
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
#PROJECT_ROOT="${HOME}/scripts/c3c" # local debugging
PROJECT_ROOT="${SCRIPT_DIR}/c3c"
BUILD_DIR="${SCRIPT_DIR}/build"
SYS_LIB_DIR="${BUILD_DIR}/wasm32-emscripten"
DIST_DIR="${SCRIPT_DIR}/dist"
HOST_LIB_DIR="${PROJECT_ROOT}/lib"
RAYLIB_LIB="${SCRIPT_DIR}/lib/raylib6.c3l"

echo "Build Type:     ${BUILD_TYPE}"
echo "LLVM Tag:       ${LLVM_TAG}"
echo "Project Root:   ${PROJECT_ROOT}"
echo "Build Output:   ${BUILD_DIR}"
echo "Dist Directory: ${DIST_DIR}"
echo "Raylib Library: ${RAYLIB_LIB}"

# 1. Build and copy Emscripten system static archives for C3 builtin linker
mkdir -p "${SYS_LIB_DIR}"
embuilder build libc libdlmalloc libstubs libsockets libclang_rt.builtins

EM_CACHE="$(em-config CACHE)"
EM_CACHE_DIR="${EM_CACHE}/sysroot/lib/wasm32-emscripten"

for lib in libc.a libdlmalloc.a libstubs.a libsockets.a libclang_rt.builtins.a; do
  if [ -f "${EM_CACHE_DIR}/${lib}" ]; then
    cp "${EM_CACHE_DIR}/${lib}" "${SYS_LIB_DIR}/"
  else
    echo "Warning: ${lib} not found in ${EM_CACHE_DIR}"
  fi
done

# Create a dummy libm.a placeholder.
# Ensure any old, copied libm.a is completely deleted,
# as 'emar rcs' will append to an existing archive rather than overwrite it.
rm -f "${SYS_LIB_DIR}/libm.a"
echo "int __dummy_libm;" > "${SYS_LIB_DIR}/dummy_m.c"
emcc -c "${SYS_LIB_DIR}/dummy_m.c" -o "${SYS_LIB_DIR}/dummy_m.o"
emar rcs "${SYS_LIB_DIR}/libm.a" "${SYS_LIB_DIR}/dummy_m.o"
rm -f "${SYS_LIB_DIR}/dummy_m.c" "${SYS_LIB_DIR}/dummy_m.o"

# 2. Configure and compile c3c to WebAssembly
emcmake cmake -B "${BUILD_DIR}" -S "${PROJECT_ROOT}" -G Ninja \
  -DCMAKE_C_COMPILER_LAUNCHER=ccache \
  -DCMAKE_CXX_COMPILER_LAUNCHER=ccache \
  -DCMAKE_BUILD_TYPE="${BUILD_TYPE}" \
  -DC3_WITH_LLVM=ON \
  -DC3_FETCH_LLVM=ON \
  -DC3_LLVM_TAG="${LLVM_TAG}" \
  -DC3_LINK_DYNAMIC=OFF \
  -DC3_ENABLE_CLANGD_LSP=OFF \
  -DC3_AVR_DISABLE=ON \
  -DBUILD_SHARED_LIBS=OFF \
  -DCMAKE_EXPORT_COMPILE_COMMANDS=OFF \
  -DCMAKE_FIND_ROOT_PATH_MODE_LIBRARY=BOTH \
  -DCMAKE_EXE_LINKER_FLAGS="-sALLOW_MEMORY_GROWTH=1 -sFORCE_FILESYSTEM=1 -sEXIT_RUNTIME=0 -sINITIAL_MEMORY=256MB -sSTACK_SIZE=8MB -sERROR_ON_UNDEFINED_SYMBOLS=0 -sEXPORTED_RUNTIME_METHODS=FS,callMain -sEXPORTED_FUNCTIONS=_main,_fflush --preload-file ${HOST_LIB_DIR}@/usr/lib/c3 --preload-file ${SYS_LIB_DIR}@/usr/lib/c3/wasm32-emscripten --preload-file ${RAYLIB_LIB}@/usr/lib/c3/lib/raylib6.c3l"

cmake --build "${BUILD_DIR}"

# 3. Build standalone Emscripten runtime JS glue (with GLFW3 and WebGL2 support)
echo "Building standalone Emscripten runtime JS glue..."
emcc -xc /dev/null -o "${BUILD_DIR}/emscripten_runtime.js" \
  -s INCLUDE_FULL_LIBRARY=1 \
  -s LINKABLE=1 \
  -s ASSERTIONS=0 \
  -s ERROR_ON_UNDEFINED_SYMBOLS=0 \
  -s FORCE_FILESYSTEM=1 \
  -s ALLOW_MEMORY_GROWTH=1 \
  -s EXIT_RUNTIME=0 \
  -s MODULARIZE=1 \
  -s EXPORT_NAME=C3EmscriptenRuntime \
  -s INCOMING_MODULE_JS_API="['wasmBinary','print','printErr','onExit','noInitialRun','canvas']" \
  -s USE_GLFW=3 \
  -s USE_WEBGL2=1

# Clean up the dummy .wasm file generated from /dev/null compilation (the runtime uses user-provided wasmBinary)
rm -f "${BUILD_DIR}/emscripten_runtime.wasm"

# Post-process emscripten_runtime.js (each step asserts it applied):
#  1. wasmImports Proxy: raylib built by c3c's builtin linker passes EM_ASM code as
#     strings, run via new Function(); also clipboard, SetCanvasIdJs and stubs for
#     missing imports.
#  2. syncHeapGlobals: EM_ASM code reads the HEAP* views from globalThis.
#  3. Expose wasmExports/FS on Module and miniaudio's callbacks on globalThis.
#  4. GLFW keydown: dispatch printable characters, keep browser shortcuts.
#  5. Window sizing: no resize listener, InitWindow(0, 0) and the video mode use
#     the canvas wrapper size, size callbacks fire on registration.
#  6. exit() always calls Module.onExit and stops the program, also while the
#     runtime is kept alive for a main loop.
python3 - << 'PY_EOF' "${BUILD_DIR}/emscripten_runtime.js"
import sys

out_path = sys.argv[1]
with open(out_path, "r") as f:
    content = f.read()

proxy_patch = """
var syncHeapGlobals = function() {
  if (typeof HEAPF32 !== "undefined" && typeof globalThis !== "undefined") {
    globalThis.HEAP8 = HEAP8;
    globalThis.HEAP16 = HEAP16;
    globalThis.HEAPU8 = HEAPU8;
    globalThis.HEAPU16 = HEAPU16;
    globalThis.HEAP32 = HEAP32;
    globalThis.HEAPU32 = HEAPU32;
    globalThis.HEAPF32 = HEAPF32;
    globalThis.HEAPF64 = HEAPF64;
  }
};

var readEmAsmArgs = function(sigPtr, argbuf) {
  if (!sigPtr) return [];
  var sig = UTF8ToString(sigPtr);
  var args = [];
  var buf = argbuf;
  for (var i = 0; i < sig.length; i++) {
    var type = sig[i];
    if (type === "i") {
      args.push(HEAP32[buf >> 2]);
      buf += 4;
    } else if (type === "d") {
      args.push(HEAPF64[buf >> 3]);
      buf += 8;
    } else if (type === "p") {
      args.push(HEAPU32[buf >> 2]);
      buf += 4;
    } else if (type === "w") {
      args.push(HEAP32[buf >> 2]);
      buf += 8;
    }
  }
  return args;
};

var runDynamicEmAsm = function(code, sigPtr, argbuf) {
  syncHeapGlobals();
  var jsCode = UTF8ToString(code);
  var args = readEmAsmArgs(sigPtr, argbuf);
  var paramNames = args.map(function(_, idx) { return "$" + idx; });
  try {
    var fn = new Function("Module", "UTF8ToString", "stringToUTF8", "lengthBytesUTF8", ...paramNames, jsCode);
    return fn(Module, UTF8ToString, stringToUTF8, lengthBytesUTF8, ...args);
  } catch (e) {
    console.error("EM_ASM error:", e, jsCode);
    return 0;
  }
};

var _emscripten_asm_const_int = function(code, sigPtr, argbuf) {
  return runDynamicEmAsm(code, sigPtr, argbuf) | 0;
};
var _emscripten_asm_const_double = function(code, sigPtr, argbuf) {
  return Number(runDynamicEmAsm(code, sigPtr, argbuf));
};
var _SetCanvasIdJs = function(out, outSize) {
  globalThis.c3ShowCanvas();
  var canvasId = "#" + ((Module.canvas && Module.canvas.id) ? Module.canvas.id : "canvas");
  stringToUTF8(canvasId, out, outSize);
};
var SetCanvasIdJs = _SetCanvasIdJs;

document.addEventListener("paste", function(e) {
  window._lastClipboardString = e.clipboardData.getData("text/plain");
  e.preventDefault();
});

var _RequestClipboardData = function() {
  return 0;
};

var _GetLastPastedText = function() {
  var str = window._lastClipboardString || "";
  var len = lengthBytesUTF8(str) + 1;
  var ptr = _malloc(len);
  stringToUTF8(str, ptr, len);
  return ptr;
};

var _SetWebClipboard = function(ptr) {
  var str = UTF8ToString(ptr);
  window._lastClipboardString = str;
  navigator.clipboard.writeText(str).catch(function() {});
};

wasmImports = new Proxy(wasmImports, {
  get(target, prop) {
    if (typeof prop === "string") {
      if (prop === "glfwGetClipboardString" || prop === "_glfwGetClipboardString") return _GetLastPastedText;
      if (prop in target) return target[prop];
      if (prop === "emscripten_asm_const_int" || prop === "_emscripten_asm_const_int") return _emscripten_asm_const_int;
      if (prop === "emscripten_asm_const_double" || prop === "_emscripten_asm_const_double") return _emscripten_asm_const_double;
      if (prop === "SetCanvasIdJs" || prop === "_SetCanvasIdJs") return _SetCanvasIdJs;
      if (prop === "__asyncjs__RequestClipboardData" || prop === "RequestClipboardData" || prop === "_RequestClipboardData") return _RequestClipboardData;
      if (prop === "GetLastPastedText" || prop === "_GetLastPastedText") return _GetLastPastedText;
      if (prop === "set_web_clipboard" || prop === "_set_web_clipboard" || prop === "SetWebClipboard" || prop === "_SetWebClipboard") return _SetWebClipboard;
      if (prop === "glfwGetProcAddress" || prop === "_glfwGetProcAddress") return function() { return 0; };
      try {
        var fn = eval("_" + prop);
        if (typeof fn === "function") return fn;
      } catch {}
      try {
        var fn = eval(prop);
        if (typeof fn === "function") return fn;
      } catch {}
      try {
        if (typeof GL !== "undefined" && typeof GL[prop] === "function") return GL[prop];
        if (typeof GLFW !== "undefined" && typeof GLFW[prop] === "function") return GLFW[prop];
      } catch {}
      return function(...args) {
        console.warn("[Emscripten Runtime] Unhandled import called: " + prop, args);
        return 0;
      };
    }
    return target[prop];
  }
});
"""

def insert_after(anchor, text):
    global content
    assert content.count(anchor) == 1, f"anchor {anchor!r}: found {content.count(anchor)}, expected 1"
    content = content.replace(anchor, anchor + text)

# 1. wasmImports Proxy, after the imports object literal
imports_start = content.index("var wasmImports = {")
imports_end = content.index("};", imports_start) + 2
content = content[:imports_end] + "\n" + proxy_patch + content[imports_end:]

# 2. Re-pin HEAP* views after every memory growth
insert_after("HEAPU64 = new BigUint64Array(b);", "\n  syncHeapGlobals();")

# 3. Module exports and miniaudio callbacks
insert_after("wasmExports = await createWasm();", """
Module['wasmExports'] = wasmExports;
Module['FS'] = FS;
syncHeapGlobals();
globalThis._ma_device_process_pcm_frames_playback__webaudio = function(pDevice, bufferSize, pIntermediaryBuffer) {
  syncHeapGlobals();
  return wasmExports.ma_device_process_pcm_frames_playback__webaudio ? wasmExports.ma_device_process_pcm_frames_playback__webaudio(pDevice, bufferSize, pIntermediaryBuffer) : 0;
};
globalThis._ma_device_process_pcm_frames_capture__webaudio = function(pDevice, bufferSize, pIntermediaryBuffer) {
  syncHeapGlobals();
  return wasmExports.ma_device_process_pcm_frames_capture__webaudio ? wasmExports.ma_device_process_pcm_frames_capture__webaudio(pDevice, bufferSize, pIntermediaryBuffer) : 0;
};
globalThis._ma_device__on_notification_unlocked = function(pDevice) {
  return wasmExports.ma_device__on_notification_unlocked ? wasmExports.ma_device__on_notification_unlocked(pDevice) : 0;
};
globalThis._ma_malloc_emscripten = function(size, alignment) {
  return wasmExports.ma_malloc_emscripten ? wasmExports.ma_malloc_emscripten(size, alignment) : (wasmExports.malloc ? wasmExports.malloc(size) : 0);
};
globalThis._ma_free_emscripten = function(ptr) {
  if (wasmExports.ma_free_emscripten) wasmExports.ma_free_emscripten(ptr);
  else if (wasmExports.free) wasmExports.free(ptr);
};""")

import re

# 4. GLFW keydown: dispatch printable characters (dead keys, backticks), keep browser shortcuts
kd_pattern = r'onKeydown:\(event\) => \{\s*GLFW\.onKeyChanged\(event\.keyCode, (1|GLFW_PRESS)\);[\s\S]*?event\.preventDefault\(\);\s*\}\s*\},'
kd_replacement = """onKeydown:(event) => {
        GLFW.onKeyChanged(event.keyCode, PRESS_ARG);

        var isBrowserControl = (event.ctrlKey || event.metaKey) && ['r', 'w', 't', 'n', 'l', 'v'].indexOf((event.key || '').toLowerCase()) !== -1;
        if (!isBrowserControl && event.key !== 'F5' && event.key !== 'F12') {
          event.preventDefault();
        }

        if (event.key && event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
          if (GLFW.active && GLFW.active.charFunc) {
            var cp = event.key.codePointAt(0);
            if (cp >= 32) {
              getWasmTableEntry(GLFW.active.charFunc)(GLFW.active.id, cp);
            }
          }
        }
      },
  onKeyPress:(event) => {},"""

content, n4 = re.subn(kd_pattern, lambda m: kd_replacement.replace('PRESS_ARG', m.group(1)), content)
assert n4 == 1, f"Failed to patch GLFW.onKeydown: matched {n4}, expected 1"

# 5. Window sizing: no window resize listener; the canvas follows its wrapper
content, n6 = re.subn(r'var _emscripten_set_resize_callback_on_thread = \([^)]*\) =>[^;]*;', r'var _emscripten_set_resize_callback_on_thread = () => 0;', content)
assert n6 == 1, f"Failed to patch _emscripten_set_resize_callback_on_thread: matched {n6}, expected 1"

#    InitWindow(0, 0): use the canvas wrapper size (or the screen size)
create_window_pattern = r'if \(width <= 0 \|\| height <= 0\) return 0;'
create_window_replacement = """if (width <= 0 || height <= 0) {
          var wrapper = document.querySelector(".canvas-wrapper");
          var w = (wrapper && wrapper.clientWidth > 0) ? wrapper.clientWidth : (typeof screen !== "undefined" && screen.width > 0 ? screen.width : 800);
          var h = (wrapper && wrapper.clientHeight > 0) ? wrapper.clientHeight : (typeof screen !== "undefined" && screen.height > 0 ? screen.height : 450);
          if (width <= 0) width = w;
          if (height <= 0) height = h;
        }"""
content, n7 = re.subn(create_window_pattern, create_window_replacement, content)
assert n7 == 1, f"Failed to patch createWindow: matched {n7}, expected 1"

#    Video mode: canvas wrapper size (or the screen size)
video_mode_replacement = """var _glfwGetVideoMode = (monitor) => {
      var wrapper = document.querySelector(".canvas-wrapper");
      var w = (wrapper && wrapper.clientWidth > 0) ? wrapper.clientWidth : (typeof screen !== "undefined" && screen.width > 0 ? screen.width : 800);
      var h = (wrapper && wrapper.clientHeight > 0) ? wrapper.clientHeight : (typeof screen !== "undefined" && screen.height > 0 ? screen.height : 450);
      GLFW.videoMode ||= _malloc(24);
      HEAP32[((GLFW.videoMode)>>2)] = w;
      HEAP32[(((GLFW.videoMode)+4)>>2)] = h;
      HEAP32[(((GLFW.videoMode)+8)>>2)] = 8;
      HEAP32[(((GLFW.videoMode)+12)>>2)] = 8;
      HEAP32[(((GLFW.videoMode)+16)>>2)] = 8;
      HEAP32[(((GLFW.videoMode)+20)>>2)] = 60;
      return GLFW.videoMode;
    };"""
content, n8 = re.subn(r'var _glfwGetVideoMode = \([^)]*\) => 0;', video_mode_replacement, content)
assert n8 == 1, f"Failed to patch _glfwGetVideoMode: matched {n8}, expected 1"

#    Size callbacks fire once on registration
wsc_pattern = r'win\.windowSizeFunc = cbfun;\s*return prevcbfun;'
wsc_replacement = """win.windowSizeFunc = cbfun;
        if (cbfun && win.width > 0 && win.height > 0) {
          getWasmTableEntry(cbfun)(win.id, win.width, win.height);
        }
        return prevcbfun;"""
content, n9 = re.subn(wsc_pattern, wsc_replacement, content)
assert n9 == 1, f"Failed to patch setWindowSizeCallback: matched {n9}, expected 1"

fsc_pattern = r'win\.framebufferSizeFunc = cbfun;\s*return prevcbfun;'
fsc_replacement = """win.framebufferSizeFunc = cbfun;
      if (cbfun && win.framebufferWidth > 0 && win.framebufferHeight > 0) {
        getWasmTableEntry(cbfun)(win.id, win.framebufferWidth, win.framebufferHeight);
      }
      return prevcbfun;"""
content, n10 = re.subn(fsc_pattern, fsc_replacement, content)
assert n10 == 1, f"Failed to patch setFramebufferSizeCallback: matched {n10}, expected 1"

# 6. exit() always reaches Module.onExit
exit_pattern = r"if \(!keepRuntimeAlive\(\)\) \{\s*Module\['onExit'\]\?\.\(code\);\s*ABORT = true;\s*\}"
exit_replacement = "Module['onExit']?.(code);\n      ABORT = true;"
content, n11 = re.subn(exit_pattern, exit_replacement, content)
assert n11 == 1, f"Failed to patch _proc_exit: matched {n11}, expected 1"

with open(out_path, "w") as f:
    f.write(content)
PY_EOF

# 4. Assemble Deployment Directory (dist/)
#    Everything but index.html goes in dist/<content-hash>/: new URLs per build.
echo "Assembling deployment folder inside: ${DIST_DIR}..."
rm -rf "${DIST_DIR}"
STAGE_DIR="${DIST_DIR}/_stage"
mkdir -p "${STAGE_DIR}/build"

cp "${SCRIPT_DIR}/c3-worker.js" "${STAGE_DIR}/"
cp -r "${SCRIPT_DIR}/js" "${STAGE_DIR}/"
cp -r "${SCRIPT_DIR}/examples" "${STAGE_DIR}/"
cp "${BUILD_DIR}/c3c.js" "${BUILD_DIR}/c3c.data" "${BUILD_DIR}/c3c.wasm" \
   "${BUILD_DIR}/emscripten_runtime.js" "${STAGE_DIR}/build/"

BUILD_ID="$(cd "${STAGE_DIR}" && find . -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum | cut -c1-12)"
mv "${STAGE_DIR}" "${DIST_DIR}/${BUILD_ID}"

sed -e "s|src=\"js/main.js\"|src=\"${BUILD_ID}/js/main.js\"|" \
    "${SCRIPT_DIR}/index.html" > "${DIST_DIR}/index.html"
grep -q "${BUILD_ID}/js/main.js" "${DIST_DIR}/index.html"

cp "${SCRIPT_DIR}/favicon.svg" "${SCRIPT_DIR}/preview.png" "${SCRIPT_DIR}/apple-touch-icon.png" "${DIST_DIR}/"

# 5. Assemble the embed package (build/embed/): c3api.js and what it loads,
#    with the same relative layout as dist/<build id>/.
EMBED_DIR="${BUILD_DIR}/embed"
rm -rf "${EMBED_DIR}"
mkdir -p "${EMBED_DIR}/js" "${EMBED_DIR}/build"
cp "${SCRIPT_DIR}/js/c3api.js" "${SCRIPT_DIR}/js/assets.js" "${SCRIPT_DIR}/js/program-iframe.js" "${EMBED_DIR}/js/"
cp "${SCRIPT_DIR}/c3-worker.js" "${SCRIPT_DIR}/embed/example.html" "${SCRIPT_DIR}/embed/README.md" "${EMBED_DIR}/"
cp "${BUILD_DIR}/c3c.js" "${BUILD_DIR}/c3c.data" "${BUILD_DIR}/c3c.wasm" \
   "${BUILD_DIR}/emscripten_runtime.js" "${EMBED_DIR}/build/"

echo ""
echo "Build complete (build id: ${BUILD_ID})."
