#!/usr/bin/env bash
# Builds what a release publishes, into dist/.
#
#   scripts/package.sh <version> <target>
#
# The version comes from the git tag, never from a file in the repo, so it is written into this
# checkout just before building. Meant for CI: it leaves Cargo.toml and plugin.json changed.
set -euo pipefail
cd "$(dirname "$0")/.."
VERSION="$1" TARGET="$2"

sed -i -E "0,/^version = \".*\"/s//version = \"${VERSION}\"/" Cargo.toml
sed -i -E "s/(\"version\": )\"[^\"]*\"/\1\"${VERSION}\"/" plugin/.claude-plugin/plugin.json
cargo build --release --target "${TARGET}"

# The end-to-end tests look here, so they test the very files that are published.
mkdir -p target/release dist
case "${TARGET}" in
  *windows*)
    cp "target/${TARGET}/release/vibecad.exe" target/release/
    iscc="/c/Program Files (x86)/Inno Setup 6/ISCC.exe"
    [ -x "${iscc}" ] || choco install innosetup --yes --no-progress
    # Without this, Git Bash turns the options into paths.
    MSYS2_ARG_CONV_EXCL="*" "${iscc}" /Qp "/DAppVersion=${VERSION}" scripts/windows-setup.iss
    ;;
  *linux*)
    cp "target/${TARGET}/release/vibecad" target/release/
    tar -czf dist/vibecad-linux-x86_64.tar.gz --transform 's,^,vibecad/,' \
      -C target/release vibecad -C ../.. install.sh .claude-plugin plugin assets/icon.svg
    cp install.sh dist/
    ;;
esac
ls -l dist
