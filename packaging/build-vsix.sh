#!/usr/bin/env bash
# Builds ghostcoder-local-<version>.vsix without any npm packages (plain zip).
# Usage: bash packaging/build-vsix.sh   (run from the repo root)
set -e
VERSION=$(node -p "require('./package.json').version")
OUT="ghostcoder-local-$VERSION.vsix"
TMP=$(mktemp -d)
mkdir -p "$TMP/extension/lib"
cp package.json extension.js README.md LICENSE.txt "$TMP/extension/"
cp lib/*.js "$TMP/extension/lib/"
cp "packaging/[Content_Types].xml" "$TMP/"
sed "s/{{VERSION}}/$VERSION/" packaging/extension.vsixmanifest.template > "$TMP/extension.vsixmanifest"
rm -f "$OUT"
(cd "$TMP" && zip -qrX "$OLDPWD/$OUT" '[Content_Types].xml' extension.vsixmanifest extension)
rm -rf "$TMP"
echo "Built $OUT"
