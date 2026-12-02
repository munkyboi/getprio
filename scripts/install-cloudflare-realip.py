#!/usr/bin/env python3
"""Install a bounded, fresh Nginx real-IP trust list from Cloudflare."""

import argparse
import ipaddress
import os
import pathlib
import re
import subprocess
import tempfile
import time

DEFAULT_OUTPUT = "/etc/nginx/snippets/getprio-cloudflare-realip.conf"
MAX_AGE_SECONDS = 24 * 60 * 60


def read_source(source):
    if source in ("https://www.cloudflare.com/ips-v4", "https://www.cloudflare.com/ips-v6"):
        return subprocess.check_output(
            ["curl", "--fail", "--silent", "--show-error", "--max-time", "15", source],
            text=True,
            timeout=20,
        )
    if source.startswith("file://"):
        return pathlib.Path(source[7:]).read_text()
    raise ValueError("CIDR source must be an official Cloudflare URL or a local test file")


def parse_cidrs(text, version):
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    if len(lines) < (10 if version == 4 else 5) or len(lines) > 64:
        raise ValueError("CIDR list has an unexpected size")
    networks = []
    for line in lines:
        network = ipaddress.ip_network(line, strict=True)
        if network.version != version or not network.network_address.is_global or network.prefixlen == 0:
            raise ValueError("CIDR list includes an untrusted range")
        networks.append(network)
    if len(set(networks)) != len(networks):
        raise ValueError("CIDR list includes duplicates")
    return networks


def validate_include(path):
    if not path.is_file() or not 0 <= time.time() - path.stat().st_mtime <= MAX_AGE_SECONDS:
        raise ValueError("Cloudflare CIDR include is missing or stale")
    content = path.read_text()
    lines = content.splitlines()
    if not lines or lines[0] != "# Generated from https://www.cloudflare.com/ips-v4 and ips-v6." or lines[-2:] != ["real_ip_header CF-Connecting-IP;", "real_ip_recursive off;"]:
        raise ValueError("Cloudflare CIDR include is incomplete")
    if not content.endswith("\n") or any(not re.fullmatch(r"set_real_ip_from [^;]+;", line) for line in lines[1:-2]):
        raise ValueError("Cloudflare CIDR include has unexpected directives")
    entries = [line.removeprefix("set_real_ip_from ").removesuffix(";") for line in lines[1:-2]]
    parse_cidrs("\n".join(item for item in entries if ":" not in item), 4)
    parse_cidrs("\n".join(item for item in entries if ":" in item), 6)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", default=DEFAULT_OUTPUT)
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--source-v4", default="https://www.cloudflare.com/ips-v4")
    parser.add_argument("--source-v6", default="https://www.cloudflare.com/ips-v6")
    args = parser.parse_args()
    output = pathlib.Path(args.output)
    if not output.is_absolute():
        parser.error("output must be absolute")
    # The deployment invokes this program with root privileges. Only the
    # dedicated Nginx include may be read or replaced in that mode; alternate
    # paths are for non-privileged fixture tests.
    if os.geteuid() == 0 and (args.output != DEFAULT_OUTPUT or output.parent.is_symlink()):
        parser.error("privileged output must be the dedicated Nginx include")
    if output.is_symlink():
        parser.error("output must not be a symlink")
    if args.check:
        validate_include(output)
        return
    try:
        validate_include(output)
        return
    except ValueError:
        pass
    v4 = parse_cidrs(read_source(args.source_v4), 4)
    v6 = parse_cidrs(read_source(args.source_v6), 6)
    content = (
        "# Generated from https://www.cloudflare.com/ips-v4 and ips-v6.\n"
        + "".join(f"set_real_ip_from {net};\n" for net in (*v4, *v6))
        + "real_ip_header CF-Connecting-IP;\nreal_ip_recursive off;\n"
    )
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", dir=output.parent, prefix=".getprio-realip-", delete=False) as handle:
        temporary = pathlib.Path(handle.name)
        handle.write(content)
    try:
        os.chmod(temporary, 0o644)
        os.replace(temporary, output)
        validate_include(output)
    finally:
        temporary.unlink(missing_ok=True)


if __name__ == "__main__":
    main()
