#!/usr/bin/env bash
# Builds ghostcoder-local-<version>.vsix without any npm packages (plain zip).
# Usage: bash packaging/build-vsix.sh   (run from the repo root)
set -e
VERSION=$(node -p "require('./package.json').version")
OUT="ghostcoder-local-$VERSION.vsix"
TMP=$(mktemp -d)
mkdir -p "$TMP/extension/lib" "$TMP/extension/media" "$TMP/extension/bin"
cp package.json extension.js README.md LICENSE.txt "$TMP/extension/"
cp lib/*.js "$TMP/extension/lib/"
cp media/* "$TMP/extension/media/"
cp bin/*.js "$TMP/extension/bin/" 2>/dev/null || true
cp "packaging/[Content_Types].xml" "$TMP/"
sed "s/{{VERSION}}/$VERSION/" packaging/extension.vsixmanifest.template > "$TMP/extension.vsixmanifest"
rm -f "$OUT"
(cd "$TMP" && zip -qrX "$OLDPWD/$OUT" '[Content_Types].xml' extension.vsixmanifest extension)
rm -rf "$TMP"
echo "Built $OUT"
