#!/usr/bin/env bash
set -euo pipefail

project_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
appimage_dir="$HOME/.local/opt/penguinplay"
appimage_path="$appimage_dir/PenguinPlay.AppImage"
icon_dir="$HOME/.local/share/icons/hicolor/scalable/apps"
icon_path="$icon_dir/penguinplay.svg"
desktop_dir="$HOME/.local/share/applications"
desktop_path="$desktop_dir/penguinplay.desktop"

# Pick the latest versioned AppImage (or a single AppImage in dist/).
shopt -s nullglob
appimages=("$project_dir"/dist/PenguinPlay-*.AppImage)
if (( ${#appimages[@]} > 1 )); then
  appimage_source="$(printf '%s\n' "${appimages[@]}" | sort -V | tail -n 1)"
elif (( ${#appimages[@]} == 1 )); then
  appimage_source="${appimages[0]}"
else
  appimage_source="$project_dir/dist/PenguinPlay.AppImage"
fi

if [[ ! -x "$appimage_source" ]]; then
  printf 'Packaged AppImage not found in %s/dist\n' "$project_dir" >&2
  printf 'Run npm ci and npm run dist first.\n' >&2
  exit 1
fi

mkdir -p "$appimage_dir" "$icon_dir" "$desktop_dir"
install -m 755 "$appimage_source" "$appimage_path"
install -m 644 "$project_dir/assets/penguinplay.svg" "$icon_path"
sed -e "s|@APPIMAGE_PATH@|$appimage_path|g" -e "s|@ICON_PATH@|$icon_path|g" \
  "$project_dir/packaging/penguinplay.desktop.in" > "$desktop_path"
chmod 644 "$desktop_path"

if command -v desktop-file-validate >/dev/null 2>&1; then
  desktop-file-validate "$desktop_path"
fi
if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database "$desktop_dir" || true
fi

printf 'PenguinPlay installed (%s). Launch it from your app launcher.\n' "$(basename "$appimage_source")"
printf 'Launcher: %s\n' "$desktop_path"