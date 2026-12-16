# C3 embed

Compile and run C3 programs in a web page, entirely client-side.

## Install

Unzip `c3-embed.zip` into your site, for example under `/c3/`. Keep the
layout: `js/c3api.js` loads `../build/*` and `../c3-worker.js` relative to
itself. See `example.html`.

The page must be served over HTTP(S), not opened from `file://`.

## Use

```js
import { loadC3 } from '/c3/js/c3api.js';

const c3 = await loadC3();
const { compile, run } = await c3.run(source);

if (!compile.ok) show(compile.stderr);   // compiler errors
else show(run.stdout + run.stderr);      // program output
```

`build/c3c.wasm` is large: call `loadC3()` when the user first runs code, not
on page load. Later calls return the same instance.

## API

### `loadC3()` → `Promise<C3>`

Downloads and compiles the compiler.

### `c3.run(source, options?)` → `Promise<{ compile, run }>`

Compiles `source`; if that succeeds, runs it.

`compile`: `{ ok, stdout, stderr, error, wasmSize }`
`run`: `{ stdout, stderr, exitCode, error }`, or `null` if compilation failed.

Options, all optional:

| Option             | Description |
|--------------------|-------------|
| `flags`            | Extra c3c flags, e.g. `"-O1"` |
| `container`        | Element that receives the program's canvas. Without it the program runs hidden. |
| `signal`           | `AbortSignal`. Stops downloads, compiler or program; the promise rejects with its reason. |
| `onStatus`         | `(text)` progress: asset downloads, `Compiling...`, `Running` |
| `onCompilerOutput` | `(text, isStderr)` as the compiler prints |
| `onCompiled`       | `(compile)` when compilation ends, before the program starts |
| `onCanvas`         | `()` when the program opens a window |
| `onOutput`         | `(text, isStderr)` as the program prints |

Each run uses its own worker and iframe; runs may overlap. The program's
iframe is removed when it ends. A program that keeps a main loop running
(e.g. raylib) does not end on its own: abort its `signal` to stop it.

Lines like `// @asset: <url> -> <path>` in the source download `<url>` into the
program's file system at `<path>`.

### `c3.version()` → `Promise<string>`

The `c3c --version` text.
