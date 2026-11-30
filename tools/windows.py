"""Package the Windows desktop application with a pinned official Node runtime."""
import argparse
import hashlib
import os
from pathlib import Path
import subprocess
import tempfile
import urllib.request
import zipfile

from package import FILES, ROOT

NODE_VERSION = "24.22.3"
RUNTIMES = {
    "x64": ("amd64", "e612af99f626ab415ea225af6bce5c971feb448cb5cae250bb1c3fa50c5f7d9f"),
    "arm64": ("arm64", "b3cc74a295b39d4f273271e96f58c06dd2b35757ca12abec64c7d0598b434f14"),
}


def build(arch, output, runtime=None):
    output = output.resolve()
    if output.suffix.lower() != ".zip":
        raise ValueError("Expected an output path ending in .zip")
    goarch, digest = RUNTIMES[arch]
    node = f"node-v{NODE_VERSION}-win-{arch}"
    with tempfile.TemporaryDirectory(dir=output.parent) as tmp:
        work = Path(tmp)
        if runtime is None:
            runtime = work / (node + ".zip")
            urllib.request.urlretrieve(f"https://nodejs.org/dist/v{NODE_VERSION}/{node}.zip", runtime)
        with runtime.open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() != digest:
                raise ValueError("Official Node.js ZIP checksum mismatch")

        launcher = work / "Stream Lights.exe"
        subprocess.run(["go", "build", "-trimpath", "-buildvcs=false", "-ldflags=-s -w -buildid=",
                        "-o", str(launcher), "windows/launcher.go"], cwd=ROOT,
                       env={**os.environ, "GOOS": "windows", "GOARCH": goarch, "CGO_ENABLED": "0"}, check=True)
        result = work / "release.zip"

        def add(archive, name, data):
            entry = zipfile.ZipInfo("Stream Lights/" + name, (2026, 1, 1, 0, 0, 0))
            entry.create_system = 3
            entry.external_attr = 0o100644 << 16
            archive.writestr(entry, data, compress_type=zipfile.ZIP_DEFLATED)

        go_root = Path(subprocess.check_output(["go", "env", "GOROOT"], text=True).strip())
        go_license = next((p / "LICENSE" for p in (go_root, go_root.parent) if (p / "LICENSE").is_file()), None)
        if go_license is None:
            raise FileNotFoundError("The Go distribution LICENSE was not found")
        with zipfile.ZipFile(result, "w") as out, zipfile.ZipFile(runtime) as vendor:
            add(out, launcher.name, launcher.read_bytes())
            add(out, "runtime/node.exe", vendor.read(node + "/node.exe"))
            add(out, "runtime/LICENSE.txt", vendor.read(node + "/LICENSE"))
            add(out, "runtime/Go-LICENSE.txt", go_license.read_bytes())
            add(out, "README.txt", (ROOT / "windows/README.txt").read_text(encoding="utf-8").replace("\n", "\r\n").encode("utf-8-sig"))
            for name in FILES:
                if name == "twitch_lights/distribution.json" or name.startswith(("twitch_lights/src/", "twitch_lights/public/")):
                    add(out, "app/" + name.removeprefix("twitch_lights/"), (ROOT / name).read_bytes())
        with zipfile.ZipFile(result) as out:
            if out.testzip() is not None:
                raise ValueError("ZIP integrity check failed")
        os.replace(result, output)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("arch", choices=RUNTIMES)
    parser.add_argument("output", type=Path)
    parser.add_argument("--runtime-zip", type=Path, help="Already downloaded official Node.js Windows ZIP")
    args = parser.parse_args()
    build(args.arch, args.output, args.runtime_zip)
