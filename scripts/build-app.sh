#!/bin/zsh
set -euo pipefail
cd "${0:A:h:h}"

if [[ -f ".env.build" ]]; then
  set -a
  source ".env.build"
  set +a
fi

swift build -c release
binary_dir="$(swift build -c release --show-bin-path)"
app="$PWD/dist/Deskany.app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
cp "$binary_dir/Deskany" "$app/Contents/MacOS/Deskany"
cp scripts/Info.plist "$app/Contents/Info.plist"

if [[ -n "${DESKANY_RELAY_URL:-}" ]]; then
  node --input-type=module -e "
    import fs from 'node:fs';
    fs.writeFileSync(process.argv[1], JSON.stringify({
      relayEndpoint: process.env.DESKANY_RELAY_URL || '',
      accessKey: process.env.DESKANY_ACCESS_KEY || ''
    }));
  " "$app/Contents/Resources/deskany-config.json"
  chmod 0644 "$app/Contents/Resources/deskany-config.json"
else
  rm -f "$app/Contents/Resources/deskany-config.json"
fi

codesign --force --sign - --identifier com.deskany.app "$app"
echo "Built $app"
