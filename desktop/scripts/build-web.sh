#!/usr/bin/env bash
# Builds BentoPDF's static site with every WASM/OCR asset bundled, so the
# Electron app works fully offline. Run after `npm ci` in the repo root.
# Output: ./dist   (also usable locally: bash desktop/scripts/build-web.sh)
set -euo pipefail
cd "$(dirname "$0")/../.." # repo root

LANGS="${OCR_LANGS:-eng}" # e.g. OCR_LANGS=eng,ben
# NOTE: upstream tracks ./bentopdf-airgap-bundle in git, so download into a temp dir instead
B="$(mktemp -d)"
trap 'rm -rf "$B"' EXIT
rm -rf dist

# 1. Download the WASM / OCR packages (the URL is only a placeholder; Docker is skipped)
bash scripts/prepare-airgap.sh --skip-docker --output-dir "$B" \
    --wasm-base-url http://localhost/wasm --ocr-languages "$LANGS"

# 2. Extract into public/wasm using the same layout as upstream's generated setup script
W=public/wasm
rm -rf "$W"
mkdir -p "$W"/{pymupdf,gs,cpdf,ocr/core,ocr/lang-data,ocr/fonts}
mkdir -p "$B"/{gs,cpdf,tess}

tar xzf "$B"/bentopdf-pymupdf-wasm-*.tgz -C "$W/pymupdf" --strip-components=1

tar xzf "$B"/bentopdf-gs-wasm-*.tgz -C "$B/gs" # gs.js + gs.wasm at gs/ root
if [ -d "$B/gs/package/assets" ]; then
    cp -r "$B/gs/package/assets/." "$W/gs/"
else
    cp -r "$B/gs/package/." "$W/gs/"
fi

tar xzf "$B"/coherentpdf-*.tgz -C "$B/cpdf" # coherentpdf.browser.min.js at cpdf/ root
if [ -d "$B/cpdf/package/dist" ]; then
    cp -r "$B/cpdf/package/dist/." "$W/cpdf/"
else
    cp -r "$B/cpdf/package/." "$W/cpdf/"
fi

tar xzf "$B"/tesseract.js-[0-9]*.tgz -C "$B/tess"
cp "$B/tess/package/dist/worker.min.js" "$W/ocr/worker.min.js"
tar xzf "$B"/tesseract.js-core-*.tgz -C "$W/ocr/core" --strip-components=1
cp "$B"/tesseract-langdata/*.traineddata.gz "$W/ocr/lang-data/"
cp "$B"/ocr-fonts/* "$W/ocr/fonts/"

# Strip demo pages, type definitions, source maps, and docs (keep LICENSE* for compliance)
find "$W" -type f \( -name '*.html' -o -name '*.d.ts' -o -name '*.map' -o -name '*.md' -o -iname 'readme*' -o -iname 'changelog*' \) ! -iname 'license*' -delete
# Tesseract only loads the SIMD .wasm.js builds on the CPUs Electron targets here
find "$W/ocr/core" -type f -name 'tesseract-core*' ! -name '*simd*.wasm.js' -delete

# Fail early if a file the app requests is not where it will look for it
for f in pymupdf gs/gs.js gs/gs.wasm cpdf/coherentpdf.browser.min.js ocr/worker.min.js ocr/core; do
    [ -e "$W/$f" ] || {
        echo "Missing $W/$f: package layout changed upstream?"; exit 1
    }
done

# 3. Build with the WASM URLs pointing at the Electron app's own origin
export NODE_OPTIONS=--max-old-space-size=4096
SIMPLE_MODE=true \
    VITE_WASM_PYMUPDF_URL=app://bentopdf/wasm/pymupdf/ \
    VITE_WASM_GS_URL=app://bentopdf/wasm/gs/ \
    VITE_WASM_CPDF_URL=app://bentopdf/wasm/cpdf/ \
    VITE_TESSERACT_WORKER_URL=app://bentopdf/wasm/ocr/worker.min.js \
    VITE_TESSERACT_CORE_URL=app://bentopdf/wasm/ocr/core \
    VITE_TESSERACT_LANG_URL=app://bentopdf/wasm/ocr/lang-data \
    VITE_TESSERACT_AVAILABLE_LANGUAGES="$LANGS" \
    VITE_OCR_FONT_BASE_URL=app://bentopdf/wasm/ocr/fonts \
    npm run build || echo "::warning::npm run build exited non-zero (often the final SEO audit); checking dist/"

[ -f dist/index.html ] || {
    echo "dist/index.html missing: the build really failed"; exit 1
}
for f in gs/gs.js gs/gs.wasm cpdf/coherentpdf.browser.min.js ocr/worker.min.js; do
    [ -e "dist/wasm/$f" ] || {
        echo "dist/wasm/$f missing after build"; exit 1
    }
done

find dist/wasm -type f \( -name '*.html' -o -name '*.d.ts' -o -name '*.md' -o -iname 'readme*' -o -iname 'changelog*' \) ! -iname 'license*' -delete
find dist -type f -name '*.map' -delete
echo "dist/ ready"
