import path from 'path';
import { createRequire } from 'module';

// pdfjs-dist is an optionalDependency, so the resolve is deferred to call time —
// importing this module never throws when the optional install was skipped. Cached on first
// successful resolve. Same pattern as loadSnyk in cli-command/src/lockfileDiff.js,
// including the non-`require` binding name (see the Babel note there).
const cjsRequire = createRequire(import.meta.url);
let _pdfjsRoot;

function resolvePdfjsRoot() {
  if (_pdfjsRoot) return _pdfjsRoot;
  try {
    _pdfjsRoot = path.dirname(cjsRequire.resolve('pdfjs-dist/package.json'));
    return _pdfjsRoot;
  } catch (e) /* istanbul ignore next: only when the optional package is missing */ {
    const err = new Error(`pdfjs-dist is not available (the optional install was skipped): ${e.message}`);
    err.code = 'PDFJS_UNAVAILABLE';
    throw err;
  }
}

export function pdfjsAssets() {
  let root = resolvePdfjsRoot();
  let buildDir = path.join(root, 'legacy/build');

  return {
    root,
    buildDir,
    standardFontsDir: path.join(root, 'standard_fonts'),
    cmapsDir: path.join(root, 'cmaps'),
    // v4 ships ESM only, so the library and worker are imported as modules over
    // the asset server rather than read off disk and eval'd (see loadLibrary).
    libFile: 'pdf.mjs',
    libPath: path.join(buildDir, 'pdf.mjs'),
    workerFile: 'pdf.worker.mjs'
  };
}
