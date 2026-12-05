"""Plan or verify a developer deployment to the default Debian/Ubuntu installation."""
import argparse
import errno
from ipaddress import IPv4Address
import json
from pathlib import Path
import re
import socket
import subprocess
import sys
from urllib.parse import urlsplit


def plan(install_dir, config_dir, preferred_port=6050):
    if (install_dir / "McPanel.Api").is_file():
        return "./mcpanel.sh update --source local"
    env = config_dir / "mcpanel.env"
    if env.exists():
        # The installer ignores --port/--listen-address when preserving this file.
        match = re.search(r"""^ASPNETCORE_URLS=(["']?)http://0\.0\.0\.0:(\d+)/?\1[ \t]*$""",
                          env.read_text(), re.MULTILINE)
        if not match or not 0 < int(match[2]) < 65536:
            raise ValueError(f"Review the preserved listener in {env}. Expected http://0.0.0.0:<port>.")
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
            probe.bind(("0.0.0.0", int(match[2])))
        return "./mcpanel.sh install --source local"
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        try:
            probe.bind(("0.0.0.0", preferred_port))
        except OSError as exc:
            if exc.errno != errno.EADDRINUSE:
                raise
            probe.bind(("0.0.0.0", 0))
        port = probe.getsockname()[1]
    return f"./mcpanel.sh install --source local --listen-address 0.0.0.0 --port {port}"


def output(*command):
    return subprocess.check_output(command, text=True).strip()


def panel_port(pid, listeners):
    ports = set()
    for line in listeners.splitlines():
        fields = line.split()
        if len(fields) >= 6 and re.search(rf"\bpid={re.escape(pid)},", line):
            host, _, port = fields[3].rpartition(":")
            if host == "0.0.0.0":
                ports.add(int(port))
    if len(ports) != 1:
        raise ValueError("Expected one wildcard IPv4 listener owned by the panel. Check the bind address and run with socket-owner visibility.")
    return ports.pop()


def read_json(url, *options):
    return json.loads(output("curl", "--noproxy", "*", "--fail", "--silent", "--show-error",
                             "--max-time", "10", *options, url))


def verify(lan_ip, https_origin=None):
    address = IPv4Address(lan_ip)
    interfaces = json.loads(output("ip", "-j", "-4", "address", "show", "up"))
    assigned = {entry["local"] for iface in interfaces for entry in iface["addr_info"]}
    if address.is_loopback or address.is_unspecified or str(address) not in assigned:
        raise ValueError("Supply a non-loopback IPv4 address assigned to the intended LAN interface.")

    if https_origin:
        # status probes loopback by IP, which a private HTTPS AllowedHosts setting can reject.
        for unit in ("mcpanel.service", "mcpanel-runtime.service"):
            subprocess.run(["systemctl", "is-active", "--quiet", unit], check=True)
    else:
        manager = Path(__file__).resolve().parents[1] / "mcpanel.sh"
        subprocess.run([str(manager), "status"], check=True, stdout=subprocess.DEVNULL)
    pid = output("systemctl", "show", "--property=MainPID", "--value", "mcpanel.service")
    if not pid.isdecimal() or int(pid) <= 0:
        raise ValueError("The panel has no active MainPID.")
    port = panel_port(pid, output("ss", "-4Hltnp"))
    origin = f"http://{address}:{port}"
    headers = []
    proxy_route = []
    if https_origin:
        parsed = urlsplit(https_origin)
        if (parsed.scheme != "https" or not parsed.hostname or parsed.username is not None
                or parsed.path not in ("", "/") or parsed.query or parsed.fragment):
            raise ValueError("Supply the administrator’s private HTTPS origin, e.g. https://panel.home.arpa.")
        if parsed.hostname.rstrip(".").endswith(".localhost") or parsed.hostname.rstrip(".") == "localhost":
            raise ValueError("The administrator URL must be reachable from another device.")
        if ":" in parsed.hostname:
            raise ValueError("Use a DNS name or IPv4 address for the selected IPv4 LAN interface.")
        try:
            literal = IPv4Address(parsed.hostname)
        except ValueError:
            literal = None
        if literal is not None and literal != address:
            raise ValueError("The HTTPS IPv4 address must match the selected LAN address.")
        origin = https_origin.rstrip("/")
        headers = ["--header", f"Host: {parsed.netloc}"]
        # Exercise the co-located proxy over the chosen interface while preserving TLS/SNI.
        proxy_route = ["--resolve", f"{parsed.hostname}:{parsed.port or 443}:{address}"]

    ready = read_json(f"http://{address}:{port}/health/ready", *headers)
    if not isinstance(ready, dict) or ready.get("status") != "ready":
        raise ValueError("The panel readiness endpoint did not report ready.")
    # Require the public entry page's API on the operator's origin. A healthy
    # backend alone can still require HTTPS or be unreachable through the proxy.
    auth = read_json(f"{origin}/api/v1/auth/status", *proxy_route)
    if not isinstance(auth, dict) or not isinstance(auth.get("setupRequired"), bool):
        raise ValueError("The operator URL did not return the MC Panel authentication status.")
    return origin + "/"


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest="mode", required=True)
    modes.add_parser("plan", help="Print the install or update command to run from this checkout.")
    check = modes.add_parser("verify", help="Check both units, the listener, and the LAN access URL.")
    check.add_argument("lan_ip", help="IPv4 address of this host on the administrator’s LAN.")
    check.add_argument("--https-origin", help="Private HTTPS origin when using a reverse proxy.")
    args = parser.parse_args()
    try:
        print(plan(Path("/opt/mcpanel"), Path("/etc/mcpanel")) if args.mode == "plan"
              else verify(args.lan_ip, args.https_origin))
    except (OSError, ValueError, subprocess.CalledProcessError) as exc:
        sys.exit(str(exc))
