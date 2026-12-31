import { build } from 'esbuild'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

function bind(source, pattern, replacement) {
  const adapted = source.replace(pattern, replacement)
  if (adapted === source) throw new Error('Review the PDF.js browser imports after upgrading pdfjs-dist')
  return adapted
}

/** Keep PDF.js's optional imports inside the registered, offline browser asset graph. */
export async function buildPdfVendor(output) {
  const root = dirname(fileURLToPath(import.meta.resolve('pdfjs-dist/package.json')))
  for (const name of ['pdf', 'pdf.worker']) {
    let contents = await readFile(join(root, 'legacy/build', name + '.mjs'), 'utf8')
    if (name === 'pdf') {
      // Our URL is fixed to the application module. PDF.js's cross-origin heuristic
      // can misclassify custom schemes and create a blob wrapper rejected by CSP.
      contents = bind(contents, 'new Worker(getWorkerSrc(workerSrc),', 'new Worker(workerSrc,')
      // Do not fall back to parsing untrusted documents on the UI thread.
      contents = bind(contents, /import\(\s*(?:\/\*[^*]*\*\/\s*)*this\.workerSrc\)/,
        'Promise.reject(new Error("PDF worker unavailable"))')
    } else {
      // Bundle both software image decoders without dynamic paths or a WASM CSP grant.
      contents = bind(contents, /import\(\s*(?:\/\*[^*]*\*\/\s*)*`\$\{WasmImage\.#wasmUrl\}\$\{this\._noWasmFilename\}`\)/,
        '(this._noWasmFilename === "jbig2_nowasm_fallback.js" ? import("./wasm/jbig2_nowasm_fallback.js") : import("./wasm/openjpeg_nowasm_fallback.js"))')
    }
    await build({
      stdin: { contents, resolveDir: root, sourcefile: name + '.mjs' },
      outfile: join(output, name + '.js'), bundle: true, platform: 'browser', format: 'esm', target: 'es2022',
      // Keep the worker's 4,000+ glyph assignments as statements. A single comma
      // expression overflows recursive AST visitors in the browser boundary check.
      define: { process: 'undefined' }, minifyIdentifiers: true, minifyWhitespace: true,
      minifySyntax: name !== 'pdf.worker', legalComments: 'eof',
      banner: { js: '/*! PDF.js © Mozilla Foundation, Apache-2.0. Bundled with fixed browser imports. See pdf.LICENSE.txt. */' },
    })
  }
  // One lazy, closed lookup table for packaged fonts and CMaps. Document-provided
  // names are never interpreted as request URLs or filesystem paths.
  const resources = {}, licenses = [await readFile(join(root, 'LICENSE'), 'utf8')]
  for (const folder of ['cmaps', 'standard_fonts', 'wasm']) {
    for (const name of (await readdir(join(root, folder))).sort()) {
      const file = join(root, folder, name)
      if (name.startsWith('LICENSE')) licenses.push(`--- ${folder}/${name} ---\n${await readFile(file, 'utf8')}`)
      else if (/\.(?:bcmap|pfb|ttf)$/.test(name)) resources[name] = await readFile(file, 'base64')
    }
  }
  await writeFile(join(output, 'pdf.resources.js'), `export const resources = ${JSON.stringify(resources)}\n`)
  await writeFile(join(output, 'pdf.LICENSE.txt'), licenses.join('\n\n'))
}
