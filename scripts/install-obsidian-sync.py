#!/usr/bin/env python3
"""Install the per-user macOS job that syncs the Obsidian search index."""
import argparse
import ipaddress
import json
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
import tempfile
from urllib.parse import urlparse


LABEL = "local.learn-agent.obsidian-sync"
HOME_DIR = Path.home()
APP_DIR = HOME_DIR / "Library/Application Support/Learn Agent/Obsidian Sync"


def write_private(dest, data):
    dest.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with tempfile.NamedTemporaryFile(dir=dest.parent, delete=False) as output:
        output.write(data)
    os.replace(output.name, dest)


def find_vault(name):
    registry = HOME_DIR / "Library/Application Support/obsidian/obsidian.json"
    vaults = [Path(v["path"]) for v in json.loads(registry.read_text())["vaults"].values()]
    matches = [v for v in vaults if (name is None or v.name == name) and v.is_dir()]
    if len(matches) != 1:
        raise SystemExit("Specify --vault or --vault-path to select the intended local Obsidian vault.")
    return matches[0]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--vault", help="Name of the local Obsidian vault (optional when only one is registered)")
    parser.add_argument("--vault-path", type=Path)
    parser.add_argument("--endpoint", required=True)
    parser.add_argument("--token-file", required=True, type=Path)
    args = parser.parse_args()
    if sys.platform != "darwin":
        raise SystemExit("This background job requires macOS.")
    url = urlparse(args.endpoint)
    local_host = url.hostname == "localhost"
    try:
        address = ipaddress.ip_address(url.hostname or "")
        local_host = address.is_loopback or address in ipaddress.ip_network("100.64.0.0/10") or address in ipaddress.ip_network("fd7a:115c:a1e0::/48")
    except ValueError:
        pass
    if (not url.hostname or url.path != "/api/learn/obsidian" or url.username or url.password or url.query or url.fragment
            or not (url.scheme == "https" or (url.scheme == "http" and local_host))):
        raise SystemExit("Use the learning server's HTTPS, Tailscale IP, or loopback /api/learn/obsidian endpoint.")
    node = shutil.which("node")
    if not node:
        raise SystemExit("Install the Node.js runtime used by the learning app first.")
    vault = (args.vault_path or find_vault(args.vault)).resolve(strict=True)
    if not (vault / ".obsidian").is_dir():
        raise SystemExit("The selected location does not contain an Obsidian vault.")
    token = args.token_file.read_text().strip()
    if len(token) < 32 or any(c.isspace() for c in token):
        raise SystemExit("The local sync token is missing or malformed.")
    root = Path(__file__).resolve().parents[1]
    APP_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
    APP_DIR.chmod(0o700)
    for relative in ("scripts/sync-obsidian.mjs", "src/reading/obsidian-metadata.js"):
        write_private(APP_DIR / relative, (root / relative).read_bytes())
    local_token = APP_DIR / "token"
    write_private(local_token, token.encode("utf-8"))
    config = APP_DIR / "config.json"
    write_private(config, json.dumps({
        "endpoint": args.endpoint, "vaultPath": str(vault), "vault": vault.name, "tokenFile": str(local_token)
    }).encode("utf-8"))
    definition = {
        "Label": LABEL,
        "ProgramArguments": [node, str(APP_DIR / "scripts/sync-obsidian.mjs"), str(config)],
        "RunAtLoad": True, "StartInterval": 60, "ProcessType": "Background",
        "EnvironmentVariables": {"NO_PROXY": url.hostname, "NODE_USE_ENV_PROXY": "0"},
        "Umask": 0o077,
        "StandardOutPath": str(APP_DIR / "sync.log"), "StandardErrorPath": str(APP_DIR / "sync.log"),
    }
    plist = HOME_DIR / "Library/LaunchAgents" / (LABEL + ".plist")
    domain = "gui/" + str(os.getuid())
    if subprocess.run(["launchctl", "print", f"{domain}/{LABEL}"], capture_output=True).returncode == 0:
        subprocess.run(["launchctl", "bootout", f"{domain}/{LABEL}"], check=True)
    write_private(plist, plistlib.dumps(definition))
    subprocess.run(["launchctl", "bootstrap", domain, str(plist)], check=True)
    print("Obsidian index sync installed. It runs on login and checks for changes every 60 seconds.")


if __name__ == "__main__":
    main()
