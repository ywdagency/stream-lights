"""Build the distributable ZIP from an explicit list of source files."""
import argparse
import json
import os
from pathlib import Path
import re
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]
FILES = (
    ".env.example", ".gitignore", "AGENTS.md", "README.md", "compose.yaml",
    "repository.yaml", "tools/package.py", "tools/windows.py", "windows/README.txt",
    "windows/launcher.go", "tests/stream-lights.test.mjs",
    "twitch_lights/config.yaml", "twitch_lights/distribution.json",
    "twitch_lights/Dockerfile", "twitch_lights/DOCS.md",
    "twitch_lights/public/index.html", "twitch_lights/public/app.js",
    "twitch_lights/public/style.css", "twitch_lights/src/auth.mjs",
    "twitch_lights/src/common.mjs", "twitch_lights/src/desktop.mjs", "twitch_lights/src/eventsub.mjs",
    "twitch_lights/src/light.mjs", "twitch_lights/src/main.mjs",
    "twitch_lights/src/server.mjs",
)


def build(output, client_id):
    output = output.resolve()
    if output.suffix.lower() != ".zip":
        raise ValueError("Expected an output path ending in .zip")
    with tempfile.NamedTemporaryFile(dir=output.parent, delete=False) as temp:
        scratch = Path(temp.name)
    try:
        with zipfile.ZipFile(scratch, "w") as archive:
            for name in FILES:
                file = ROOT / name
                if file.resolve() != file:
                    raise ValueError(f"Unexpected symbolic link in {name}")
                data = file.read_bytes()
                if name == "twitch_lights/distribution.json":
                    value = json.loads(data)["twitchClientId"] if client_id is None else client_id
                    if value and not re.fullmatch(r"[a-zA-Z0-9]{8,64}", value):
                        raise ValueError("Invalid public Twitch Client ID")
                    data = (json.dumps({"twitchClientId": value}, separators=(",", ":")) + "\n").encode()
                entry = zipfile.ZipInfo("twitch-lights/" + name, (2026, 1, 1, 0, 0, 0))
                entry.create_system = 3
                entry.external_attr = 0o100644 << 16
                archive.writestr(entry, data, compress_type=zipfile.ZIP_DEFLATED)
        with zipfile.ZipFile(scratch) as archive:
            if archive.testzip() is not None or len(archive.namelist()) != len(FILES):
                raise ValueError("Archive failed verification")
        scratch.chmod(0o644)
        os.replace(scratch, output)
    finally:
        scratch.unlink(missing_ok=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, help="Destination .zip path")
    parser.add_argument("--client-id", help="Public Twitch Client ID to include in this ZIP")
    args = parser.parse_args()
    build(args.output, args.client_id)
