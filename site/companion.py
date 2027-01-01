"""iBridgeX's Companion for iPhone, run by the Python of a-Shell or a-Shell
mini: the page, on this iPhone only, and what a page can't do for itself:

  /api/tcp/PORT   a connection to this iPhone's own services, by the loopback
  /api/loopback   the port the WireGuard app talks to
  /api/host       a computer's place on the Wi-Fi: its port and announcements
  /api/network    the Wi-Fi, mobile data and whether the loopback works
  /api/mdns, /api/ports/N   where the pairing service is
  /api/fetch      a request to Apple or GitHub
  /api/store      the folder pairing files and the sign-in are kept in
  /api/open       one of the page's links, handed to iOS
  /api/files      a file left where the Files app shows it

It has no part in what is said over them: that is all in the page's
engine.js. Only Python's own modules. It listens on 127.0.0.1 and answers only
who has the key of this start, which only the page it opens is given. The one
port open on the Wi-Fi is a pairing's, while it lasts."""

import base64
import errno
import hashlib
import hmac
import http.client
import json
import os
import random
import re
import select
import socket
import socketserver
import ssl
import struct
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.request

VERSION = "@VERSION@"
FILES = """@FILES@""".split()    # name:sha256
APPLE_ROOTS = """
@APPLE_ROOTS@
"""

ENV = os.environ
SITE = ENV.get("IBRIDGEX_SITE") or "https://iamgasgass.github.io/iBridgeX"
HOME = ENV.get("IBRIDGEX_HOME") or os.path.join(ENV.get("HOME", "."), "Documents", ".ibridgex")
DATA = os.path.join(HOME, "data")
SHOWN = ENV.get("IBRIDGEX_FILES") or os.path.join(os.path.dirname(HOME), "iBridgeX")     # in the Files app
ASHELL = ENV.get("TERM_PROGRAM") == "a-Shell"
# Where this iPhone answers itself, and the ports: others only in the tests.
LOOPBACK = ENV.get("IBRIDGEX_LOOPBACK") or "10.7.0.1"
WIREGUARD = int(ENV.get("IBRIDGEX_WIREGUARD") or 51820)
MDNS = int(ENV.get("IBRIDGEX_MDNS") or 5353)
LAN = ENV.get("IBRIDGEX_LAN")
LOCKDOWN = int(ENV.get("IBRIDGEX_LOCKDOWN") or 62078)
LIMIT = 64 << 20        # the longest body of a request, or message of a WebSocket
TYPES = {"html": "text/html; charset=utf-8", "js": "text/javascript; charset=utf-8", "css": "text/css; charset=utf-8", "svg": "image/svg+xml",
         "png": "image/png", "webmanifest": "application/manifest+json", "txt": "text/plain; charset=utf-8"}
POLICY = "; ".join(("default-src 'none'", "script-src 'self'", "worker-src 'self'", "style-src 'self'", "img-src 'self' data: blob:",
                    "media-src 'self' blob: mediastream:", "connect-src 'self' ws://127.0.0.1:* wss:", "manifest-src 'self'", "form-action 'none'",
                    "base-uri 'none'", "frame-ancestors 'none'"))
SAID = {200: "OK", 400: "Bad Request", 403: "Forbidden", 404: "Not Found", 405: "Method Not Allowed", 411: "Length Required",
        413: "Content Too Large", 500: "Internal Server Error"}
GONE = (BrokenPipeError, ConnectionResetError, ConnectionAbortedError)
SILENT = "The loopback stopped answering. Turn it off and on, then try again."


class Refused(Exception):
    """An answer that is only its status."""


class Ended(Exception):
    """The Companion can't go on: why, for the window."""


# --- the window ----------------------------------------------------------------

def italian():
    lang = next((ENV[k] for k in ("LC_ALL", "LC_MESSAGES", "LANG") if ENV.get(k)), "")
    return lang.lower().startswith("it")


def say(english="", it=None):
    """A line of the window; a closed one is no reason to stop."""
    try:
        print((it if it is not None and italian() else english), flush=True)
    except (OSError, ValueError):
        pass


def ios():
    """This iPhone's iOS, from its kernel: Darwin 24 is iOS 18, 25 is 26 and
    26 is 27, and the minor is iOS's."""
    if ENV.get("IBRIDGEX_IOS"):
        return ENV["IBRIDGEX_IOS"]
    try:
        major, minor = (int(p) for p in os.uname().release.split(".")[:2])
    except (ValueError, OSError, AttributeError):
        return "0"
    return "%d.%d" % (major - 6 if major <= 24 else major + 1, minor)


def show(url):
    """The page in a-Shell's own browser: in Safari a-Shell would be behind,
    and iOS stops what is behind."""
    if ENV.get("IBRIDGEX_NO_OPEN"):
        return
    try:
        if ASHELL and subprocess.run(["internalbrowser", url], timeout=10).returncode == 0:
            return
    except (OSError, subprocess.SubprocessError):
        pass
    say("Open this address in a-Shell's browser.", "Apri questo indirizzo nel browser di a-Shell.")


LINKS = ("https://apps.apple.com/app/id1441195209", "https://iamgasgass.github.io/iLoaderX/loopback.html#clashmi", "https://github.com/iamgasgass/iBridgeX")


def open_link(link):
    if not ASHELL:
        return False
    if "#" in link:
        link = link.split("#")[0]       # openurl would write it %23
    try:
        return subprocess.run(["openurl", link], timeout=10).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


# --- the network -----------------------------------------------------------------

def interfaces():
    """[(name, up, [(address, mask, broadcast, peer)], [IPv6])], from ifconfig."""
    try:
        text = subprocess.run(["ifconfig"], capture_output=True, text=True, timeout=10).stdout
    except (OSError, subprocess.SubprocessError, ValueError):
        text = ""
    found = []
    for line in re.sub(r"(hwassist=\S*?>)(?=\S)", r"\1\n", text).splitlines():
        head = re.match(r"([\w.\-]+):\s*flags=\w+<([^>]*)>", line)
        words = line.split()
        if head:
            found.append((head[1], "UP" in head[2].split(","), [], []))
        elif found and words[:1] == ["inet"] and len(words) > 1:
            after = {k: words[words.index(k) + 1] for k in ("netmask", "broadcast", "-->") if k in words[:-1]}
            mask = after.get("netmask", "")
            if re.fullmatch(r"0x[0-9a-f]{8}", mask):
                mask = socket.inet_ntoa(bytes.fromhex(mask[2:]))
            found[-1][2].append((words[1], mask, after.get("broadcast"), after.get("-->", "")))
        elif found and words[:1] == ["inet6"] and len(words) > 1:
            found[-1][3].append(words[1])
    return found


def routed():
    """The address the system uses towards a home network: nothing is sent."""
    for target in ("192.168.1.1", "10.255.255.255", "172.16.0.1"):
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            try:
                s.connect((target, 9))
                return s.getsockname()[0]
            except OSError:
                pass
    return None


def network():
    """{wifi: {ip, broadcast, v6, index} or None, mobile, vpn}."""
    if LAN:
        return {"wifi": {"ip": LAN, "broadcast": None, "v6": None, "index": 0}, "mobile": False, "vpn": ""}
    all_, wifi, mobile, vpn = interfaces(), [], False, ""
    for name, up, v4, v6 in all_:
        for address, mask, broadcast, peer in v4:
            if address.startswith(("127.", "169.254.")):
                continue
            # Wi-Fi is usually en0, not always.
            if re.fullmatch(r"en\d+", name):
                link = next((a.split("%")[0] for a in v6 if a.lower().startswith("fe80")), None)
                wifi.append((name, {"ip": address, "broadcast": broadcast, "v6": link, "index": 0}))
            elif name.startswith(("utun", "ipsec")) and (address.startswith("10.7.") or peer.startswith("10.7.")):
                vpn = {"10.7.0.10": "WireGuard", "10.7.0.0": "LocalDevVPN"}.get(address, name)
        if name.startswith("pdp_ip") and up and (v4 or any(not a.lower().startswith("fe80") for a in v6)):
            mobile = True
    route = routed() if len(wifi) > 1 else None
    wifi.sort(key=lambda w: (w[1]["ip"] != route, w[0] != "en0"))
    if wifi:
        try:
            wifi[0][1]["index"] = socket.if_nametoindex(wifi[0][0])
        except (OSError, AttributeError):
            pass
    return {"wifi": wifi[0][1] if wifi else None, "mobile": mobile, "vpn": vpn}


def loops():
    """Whether a connection to the loopback's address comes back to this
    iPhone from it, as its services will see ours."""
    with socket.socket() as listener, socket.socket() as dial:
        try:
            listener.bind(("0.0.0.0", 0))
            listener.listen(1)
            listener.settimeout(0.5)
            dial.settimeout(0.8)
            dial.connect((LOOPBACK, listener.getsockname()[1]))
            came, address = listener.accept()
            came.close()
            return address[0] == LOOPBACK
        except OSError:
            return False


def local_network(ip):
    """Whether iOS lets this app talk on the Wi-Fi. The first time, asking
    makes iOS show its question."""
    question = struct.pack(">6H", 0, 0, 1, 0, 0, 0) + b"".join(bytes((len(p),)) + p for p in (b"_remotepairing", b"_tcp", b"local")) + b"\0\0\x0c\0\x01"
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        try:
            s.sendto(question, (ip, MDNS))
            return True
        except OSError:
            return False


def ask_mdns(question):
    """What this iPhone's own mDNSResponder answers within a second."""
    wifi, out = network()["wifi"], []
    if not wifi:
        return out
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        s.sendto(question, (wifi["ip"], MDNS))
        end = time.monotonic() + 1
        while time.monotonic() < end and select.select([s], [], [], max(0, end - time.monotonic()))[0]:
            out.append(s.recvfrom(9000)[0])
    return out


STRETCH, WINDOW, RATE = 1024, 64, 250


def open_ports(first):
    """Which of 1024 ports from `first` take a connection: at most 64 waiting
    and 250 new a second, which iOS bears."""
    last, waiting, found, began = min(first + STRETCH, 65536), {}, [], time.monotonic()
    port = first
    while port < last or waiting:
        while port < last and len(waiting) < WINDOW and port - first < (time.monotonic() - began) * RATE + WINDOW:
            s = socket.socket()
            s.setblocking(False)
            code = s.connect_ex((LOOPBACK, port))
            if code in (0, errno.EINPROGRESS, errno.EWOULDBLOCK):
                waiting[s] = (port, time.monotonic() + 2)
            else:
                s.close()
            port += 1
        ready = select.select([], list(waiting), [], 0.05)[1] if waiting else []
        now = time.monotonic()
        for s, (number, until) in list(waiting.items()):
            if s in ready:
                # A connection can meet itself on its own port: that is nobody.
                if s.getsockopt(socket.SOL_SOCKET, socket.SO_ERROR) == 0 and s.getsockname()[1] != number:
                    found.append(number)
            elif now < until:
                continue
            del waiting[s]
            s.close()
        if not waiting:
            time.sleep(0.01)
    return {"open": found, "next": last}


# --- WebSocket ---------------------------------------------------------------------

class WebSocket:
    """The page's end of a WebSocket (RFC 6455), after the handshake."""

    def __init__(self, sock, rest):
        self.sock, self.buf, self.parts, self.lock = sock, bytearray(rest), [], threading.Lock()

    def fileno(self):
        return self.sock.fileno()

    def send(self, data):
        """Bytes as they are; anything else as JSON."""
        op = 0x82
        if not isinstance(data, (bytes, bytearray, memoryview)):
            op, data = 0x81, json.dumps(data).encode()
        n = len(data)
        head = bytes((op, n)) if n < 126 else struct.pack(">BBH", op, 126, n) if n < 65536 else struct.pack(">BBQ", op, 127, n)
        with self.lock:
            self.sock.sendall(head + data)

    def _frame(self):
        """One whole frame of what has come, (last, op, data), or None."""
        b = self.buf
        if len(b) < 2:
            return None
        n, at = b[1] & 0x7F, 2
        if n >= 126:
            size = 2 if n == 126 else 8
            if len(b) < 2 + size:
                return None
            n, at = int.from_bytes(b[2:2 + size], "big"), 2 + size
        if not b[1] & 0x80 or n > LIMIT:
            raise ConnectionResetError("not a browser's frame")
        if len(b) < at + 4 + n:
            return None
        mask, data = bytes(b[at:at + 4]), bytes(b[at + 4:at + 4 + n])
        last, op = b[0] & 0x80, b[0] & 15
        del b[:at + 4 + n]
        if n:
            data = (int.from_bytes(data, "big") ^ int.from_bytes((mask * (n // 4 + 1))[:n], "big")).to_bytes(n, "big")
        return last, op, data

    def take(self):
        """The messages whole already: bytes, or str for text. None once the page closed it."""
        out = []
        while True:
            f = self._frame()
            if f is None:
                return out
            last, op, data = f
            if op == 8:
                return out + [None]
            if op == 9:
                with self.lock:
                    self.sock.sendall(bytes((0x8A, len(data))) + data)
            elif op in (0, 1, 2):
                if op:
                    self.parts, self.kind = [], op
                self.parts.append(data)
                if last:
                    whole, self.parts = b"".join(self.parts), []
                    out.append(whole.decode() if self.kind == 1 else whole)

    def read(self):
        """Reads once (the socket has something), then `take`."""
        data = self.sock.recv(1 << 18)
        if not data:
            return [None]
        self.buf += data
        return self.take()

    def close(self):
        try:
            with self.lock:
                self.sock.sendall(b"\x88\x00")
            self.sock.shutdown(socket.SHUT_WR)
        except OSError:
            pass


# --- what the page's sockets reach -----------------------------------------------------

def tcp(ws, port):
    """A connection to this iPhone's `port`, bytes passed both ways as they are."""
    if port == 62078:
        port = LOCKDOWN
    try:
        far = socket.create_connection((LOOPBACK, port), timeout=8)
    except ConnectionRefusedError:
        return ws.send({"error": "refused", "text": "The iPhone refused the connection."})
    except OSError:
        return ws.send({"error": "silent", "text": SILENT})
    with far:
        if far.getsockname()[1] == port:
            return ws.send({"error": "refused", "text": "The iPhone refused the connection."})
        far.settimeout(None)
        far.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        ws.send({"ok": True})

        def back():
            try:
                while True:
                    data = far.recv(1 << 18)
                    if not data:
                        break
                    ws.send(data)
            except OSError:
                pass
            ws.close()
        threading.Thread(target=back, daemon=True).start()
        try:
            messages = ws.take()
            while True:
                for m in messages:
                    if m is None:
                        return None
                    if isinstance(m, bytes):
                        far.sendall(m)
                messages = ws.read()
        except OSError:
            return None
        finally:
            try:
                far.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass


def loopback(ws):
    """The WireGuard app's datagrams, each behind the port it came from."""
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as udp:
        try:
            udp.bind(("127.0.0.1", WIREGUARD))
        except OSError:
            return ws.send({"error": "taken", "text": "another app answers WireGuard (SideStore, siboot X or iLoader X)"})
        for option in (socket.SO_RCVBUF, socket.SO_SNDBUF):
            try:
                udp.setsockopt(socket.SOL_SOCKET, option, 4 << 20)
            except OSError:
                pass
        udp.setblocking(False)
        ws.send({"ok": True})
        messages = ws.take()
        while True:
            for m in messages:
                if m is None:
                    return None
                if isinstance(m, bytes) and len(m) > 2:
                    try:
                        udp.sendto(m[2:], ("127.0.0.1", int.from_bytes(m[:2], "big")))
                    except OSError:
                        pass        # lost, as a datagram may be: TCP inside sends it again
            messages = []
            ready = select.select([ws, udp], [], [])[0]
            if udp in ready:
                for _ in range(256):
                    try:
                        data, (host, port) = udp.recvfrom(65536)
                    except (BlockingIOError, ConnectionRefusedError):
                        break
                    if host == "127.0.0.1":
                        ws.send(port.to_bytes(2, "big") + data)
            if ws in ready:
                messages = ws.read()


def listen(port=None):
    """A listener on every address, on `port` while it's free."""
    for attempt in range(30):
        number = port if port and not attempt else random.randint(49200, 61199)
        for family, everywhere in ((socket.AF_INET6, "::"), (socket.AF_INET, "0.0.0.0")):
            s = None
            try:
                s = socket.socket(family, socket.SOCK_STREAM)
                s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                if family == socket.AF_INET6:
                    s.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
                s.bind((everywhere, number))
                s.listen(4)
                s.setblocking(False)
                return s
            except OSError:
                if s:
                    s.close()
    raise OSError("no port to listen on")


class Host:
    """A computer that can be paired, for as long as the page keeps its
    WebSocket: a port Settings connects to, and announcements of it. iOS gives
    a-Shell no multicast; its mDNSResponder takes them sent to the iPhone's
    own Wi-Fi addresses, while Settings is looking. They leave from here, once
    a second, because a page's timers slow down behind another app."""

    def __init__(self, ws):
        self.ws, self.wifi, self.packets, self.near, self.paired = ws, None, {}, None, False
        self.listener, self.problem = None, ""

    def run(self):
        self.wifi = network()["wifi"]
        if not self.wifi:
            return self.ws.send({"error": "wifi", "text": "This iPhone isn't on Wi-Fi."})
        self.listener = listen()
        self.ws.send({"ok": True, "network": self.where()})
        due, look, before = 0.0, time.time() + 5, time.time()
        try:
            messages = self.ws.take()
            while True:
                for m in messages:
                    if m is None:
                        return None
                    self.hear(m)
                now = time.time()
                if now - before > 5 or now >= look:
                    # Back from a pause iOS made, its sockets may be dead.
                    self.renew(now - before > 5)
                    look, due = time.time() + 5, 0.0
                before = time.time()
                if now >= due and self.packets and not self.near:
                    self.announce("live")
                    due = now + 1
                watched = [self.ws, self.near or self.listener]
                try:
                    ready = select.select(watched, [], [], 0.25)[0]
                except (OSError, ValueError):
                    self.renew(True)
                    continue
                messages = self.ws.read() if self.ws in ready else []
                if self.near and self.near in ready:
                    self.pass_on()
                elif not self.near and self.listener in ready:
                    self.answer()
        except OSError:
            return None
        finally:
            self.announce("goodbye")
            for s in (self.near, self.listener):
                if s:
                    s.close()

    def where(self):
        return {"ip": self.wifi["ip"], "port": self.listener.getsockname()[1]}

    def hear(self, m):
        if isinstance(m, bytes):
            if self.near:
                try:
                    self.near.sendall(m)
                except OSError:
                    self.leave()
            return
        said = json.loads(m)
        if "live" in said:
            self.packets = {k: base64.b64decode(said[k]) for k in ("live", "goodbye")}
        if said.get("close") and self.near:
            self.leave()

    def renew(self, dead):
        wifi = network()["wifi"]
        if not wifi:
            return self.trouble("wifi")
        if self.near or (not dead and wifi["ip"] == self.wifi["ip"]):
            return None
        port = self.listener.getsockname()[1] if self.listener.fileno() >= 0 else None
        self.listener.close()
        self.listener, self.wifi, self.packets = listen(port), wifi, {}
        return self.ws.send({"network": self.where()})

    def trouble(self, what):
        if what != self.problem:
            self.problem = what
            self.ws.send({"problem": what})

    def announce(self, which):
        packet, through = self.packets.get(which), False
        if not packet:
            return
        wifi = self.wifi
        for family, to in ((socket.AF_INET, (wifi["ip"], MDNS)), (socket.AF_INET, (wifi["broadcast"], MDNS)), (socket.AF_INET6, (wifi["v6"], MDNS, 0, wifi["index"]))):
            if not to[0] or (family == socket.AF_INET6 and not wifi["index"]):
                continue
            try:
                with socket.socket(family, socket.SOCK_DGRAM) as s:
                    if family == socket.AF_INET:
                        s.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
                    s.sendto(packet, to)
                    through = True
            except OSError:
                pass
        if which == "live":
            self.trouble("" if through else "lan")

    def answer(self):
        try:
            self.near = self.listener.accept()[0]
        except OSError:
            return
        self.near.settimeout(30)
        self.near.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        self.ws.send({"connected": True})

    def pass_on(self):
        try:
            data = self.near.recv(1 << 16)
        except OSError:
            data = b""
        if data:
            self.ws.send(data)
        else:
            self.leave()

    def leave(self):
        self.near.close()
        self.near = None
        self.ws.send({"closed": True})


# --- requests to Apple and GitHub ---------------------------------------------------------

_context = None


def trust():
    """The public roots, and Apple's own, which its sign-in shows and public lists leave out."""
    global _context
    if _context is None:
        c = ssl.create_default_context(cafile=ENV.get("CURL_CA_BUNDLE") or None)
        if not c.cert_store_stats().get("x509_ca"):
            try:
                import certifi          # a-Shell's Python comes with it
                c.load_verify_locations(certifi.where())
            except (ImportError, OSError):
                pass
        c.load_verify_locations(cadata=APPLE_ROOTS)
        _context = c
    return _context


def why(e):
    if isinstance(e, socket.gaierror):
        return "there's no connection, or %s" % (e.strerror or "the name wasn't found")
    if isinstance(e, TimeoutError):
        return "it did not answer in time"
    if isinstance(e, ssl.SSLCertVerificationError):
        return "its certificate isn't trusted (%s)" % e.verify_message
    if isinstance(e, http.client.HTTPException):
        return "the server closed the connection"
    return getattr(e, "strerror", None) or str(e) or type(e).__name__


def request(method, url, headers, body):
    """(connection, its answer). Redirects are the page's to follow."""
    u = urllib.parse.urlsplit(url)
    port = u.port or (443 if u.scheme == "https" else 80)
    proxy = None if urllib.request.proxy_bypass(u.hostname) else urllib.request.getproxies().get(u.scheme)
    to = urllib.parse.urlsplit(proxy) if proxy else None
    at = (to.hostname, to.port or 80) if to else (u.hostname, port)
    c = http.client.HTTPSConnection(*at, timeout=60, context=trust()) if u.scheme == "https" else http.client.HTTPConnection(*at, timeout=60)
    if to:
        c.set_tunnel(u.hostname, port)
    try:
        c.putrequest(method, (u.path or "/") + ("?" + u.query if u.query else ""), skip_accept_encoding=True)
        for k, v in headers:
            c.putheader(k, v)
        if body is not None or method in ("POST", "PUT", "PATCH"):
            c.putheader("Content-Length", str(len(body or b"")))
        c.endheaders(body)
        return c, c.getresponse()
    except BaseException:
        c.close()
        raise


# --- the page's requests -------------------------------------------------------------------

class Server(socketserver.ThreadingTCPServer):
    daemon_threads = True
    allow_reuse_address = True
    request_queue_size = 64

    def handle_error(self, request, client_address):
        e = sys.exc_info()[1]
        if not isinstance(e, OSError):
            say("  %s: %s" % (type(e).__name__, e))


class Page(socketserver.BaseRequestHandler):
    def handle(self):
        s = self.request
        s.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        s.settimeout(30)
        raw = b""
        while b"\r\n\r\n" not in raw:
            data = s.recv(65536)
            if not data or len(raw) > 1 << 20:
                return
            raw += data
        s.settimeout(300)
        head, _, body = raw.partition(b"\r\n\r\n")
        try:
            self.serve(head.decode("latin-1"), body)
        except Refused as e:
            self.reply(e.args[0])
        except GONE:
            pass

    def serve(self, head, body):
        first, *lines = head.split("\r\n")
        m = re.fullmatch(r"([A-Z]+) (/\S*) HTTP/1\.[01]", first)
        fields = [re.fullmatch(r"([^:\s]+):\s*(.*?)\s*", line) for line in lines]
        if not m or not all(fields):
            raise Refused(400)
        method, target = m.groups()
        h = {f[1].lower(): f[2] for f in fields}
        c, host = self.server.companion, "127.0.0.1:%d" % self.server.server_address[1]
        # Another name for this address is another site's page trying to pass for ours.
        if h.get("host") != host or h.get("origin", "http://" + host) != "http://" + host:
            raise Refused(403)
        path, _, query = target.partition("?")
        # The address the page is opened at: a-Shell's browser would turn a # before the key into %23.
        if method == "GET" and hmac.compare_digest(path[1:].encode("latin-1"), c.key.encode()):
            path = "/"
        if not path.startswith("/api/"):
            if method not in ("GET", "HEAD"):
                raise Refused(405)
            if path not in c.page:
                raise Refused(404)
            return self.reply(200, c.page[path] if method == "GET" else b"", TYPES.get("index.html" if path == "/" else path.rsplit(".", 1)[-1], TYPES["html"] if path == "/" else "application/octet-stream"))
        upgrade = h.get("upgrade", "").lower() == "websocket"
        if not hmac.compare_digest((query if upgrade else h.get("x-key", "")).encode("latin-1"), c.key.encode()):
            raise Refused(403)
        if upgrade:
            return self.socket(path, h, body)

        length = h.get("content-length", "0")
        if "transfer-encoding" in h or not re.fullmatch(r"[0-9]{1,12}", length):
            raise Refused(411)
        if int(length) > LIMIT:
            raise Refused(413)
        body = bytearray(body)
        while len(body) < int(length):
            data = self.request.recv(1 << 20)
            if not data:
                return None
            body += data
        body = bytes(body)

        if path == "/api/fetch" and method == "POST":
            return self.fetch(body)
        if path == "/api/store" or path.startswith("/api/store/"):
            return self.store(method, path[11:], body)
        m = re.fullmatch(r"/api/files/([A-Za-z0-9_-][A-Za-z0-9._-]*)", path)
        if m and method == "PUT":
            spew(os.path.join(SHOWN, m[1]), body)
            return self.reply(200)
        if path == "/api/hello":
            return self.json({"version": VERSION, "ios": ios()})
        if path == "/api/network":
            n = network()
            n["up"], n["lan"] = loops(), local_network(n["wifi"]["ip"]) if n["wifi"] else None
            return self.json(n)
        if path == "/api/mdns" and method == "POST":
            try:
                return self.json([base64.b64encode(p).decode() for p in ask_mdns(body)])
            except OSError as e:
                return self.reply(500, why(e).encode())
        m = re.fullmatch(r"/api/ports/([0-9]{5})", path)
        if m and 49152 <= int(m[1]) <= 65535:
            return self.json(open_ports(int(m[1])))
        if path == "/api/open" and method == "POST":
            # a-Shell's browser opens a link in the page's own place: iOS opens it instead.
            link = body.decode("latin-1")
            if link not in LINKS:
                raise Refused(400)
            return self.json(open_link(link))
        if path == "/api/quit" and method == "POST":
            self.reply(200)
            return c.over.set()
        raise Refused(404)

    def socket(self, path, h, rest):
        key, m = h.get("sec-websocket-key"), re.fullmatch(r"/api/tcp/([0-9]{1,5})", path)
        what = {"/api/loopback": loopback, "/api/host": lambda ws: Host(ws).run()}.get(path)
        if m and 0 < int(m[1]) < 65536:
            what = lambda ws: tcp(ws, int(m[1]))  # noqa: E731
        if not what:
            raise Refused(404)
        if not key or "origin" not in h:
            raise Refused(400)
        accept = base64.b64encode(hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()).decode()
        self.request.sendall(("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n" % accept).encode())
        self.request.settimeout(None)
        ws = WebSocket(self.request, rest)
        try:
            what(ws)
        finally:
            ws.close()
        return None

    def head(self, status, kind, more):
        return ("HTTP/1.1 %d %s\r\nContent-Type: %s\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\n"
                "Cross-Origin-Opener-Policy: same-origin\r\nCross-Origin-Resource-Policy: same-origin\r\nContent-Security-Policy: %s\r\n"
                "Connection: close\r\n%s\r\n\r\n" % (status, SAID[status], kind, POLICY, more)).encode()

    def reply(self, status, body=b"", kind="text/plain; charset=utf-8"):
        self.request.sendall(self.head(status, kind, "Content-Length: %d" % len(body)) + body)

    def json(self, value):
        self.reply(200, json.dumps(value).encode(), "application/json")

    def fetch(self, raw):
        """A line of JSON ({method, url, headers, body}), then its body; the
        answer a line of JSON ({status, headers} or {error}), then its body as
        it comes."""
        line, _, body = raw.partition(b"\n")
        try:
            ask = json.loads(line)
            method, url, headers = ask["method"], ask["url"], [(str(k), str(v)) for k, v in ask["headers"]]
        except (ValueError, KeyError, TypeError):
            raise Refused(400) from None
        if not re.fullmatch(r"GET|HEAD|POST|PUT|PATCH|DELETE", str(method)) or not re.fullmatch(r"https?://[A-Za-z0-9.\-]+(:[0-9]{1,5})?([/?][\x21-\x7e]*)?", str(url)) \
                or not all(re.fullmatch(r"[A-Za-z0-9-]+", k) and not re.search(r"[\r\n\0]", v) for k, v in headers):
            raise Refused(400)
        try:
            c, answer = request(method, url, headers, body if ask.get("body") else None)
        except (OSError, http.client.HTTPException, ValueError) as e:
            return self.reply(200, json.dumps({"error": why(e)}).encode() + b"\n", "application/octet-stream")
        try:
            self.request.sendall(self.head(200, "application/octet-stream", "Transfer-Encoding: chunked"))
            self.chunk(json.dumps({"status": answer.status, "headers": answer.getheaders()}).encode() + b"\n")
            while True:
                data = answer.read1(1 << 18)
                if not data:
                    break
                self.chunk(data)
            # Without its last chunk the page knows the answer broke off.
            if not answer.length:
                self.request.sendall(b"0\r\n\r\n")
        except (OSError, http.client.HTTPException):
            pass
        finally:
            c.close()
        return None

    def chunk(self, data):
        self.request.sendall(b"%x\r\n" % len(data) + data + b"\r\n")

    def store(self, method, name, body):
        if not name:
            found = []
            for folder, dirs, files in os.walk(DATA):
                dirs[:] = sorted(d for d in dirs if not d.startswith("."))
                found += [os.path.relpath(os.path.join(folder, f), DATA) for f in sorted(files) if not f.startswith(".")]
            return self.json(found)
        name = urllib.parse.unquote(name[1:] if name.startswith("/") else name, "latin-1")
        if not re.fullmatch(r"[A-Za-z0-9_-][A-Za-z0-9._-]*(/[A-Za-z0-9_-][A-Za-z0-9._-]*){0,4}", name):
            raise Refused(400)
        path = os.path.join(DATA, name)
        if method == "GET":
            data = slurp(path)
            if data is None:
                raise Refused(404)
            return self.reply(200, data, "application/octet-stream")
        if method == "PUT":
            spew(path, body)
        elif method == "DELETE":
            try:
                os.remove(path)
            except OSError:
                pass
        else:
            raise Refused(405)
        return self.reply(200)


def slurp(path):
    try:
        with open(path, "rb") as f:
            return f.read()
    except OSError:
        return None


def spew(path, data):
    """Whole or not at all, and only this app's to read."""
    os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
    new = "%s.%s.new" % (path, os.urandom(4).hex())
    with open(os.open(new, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as f:
        f.write(data)
    os.replace(new, path)


# --- the start ----------------------------------------------------------------------------------

class Companion:
    def __init__(self):
        self.page, self.key, self.over, self.server, self.port = {}, os.urandom(24).hex(), threading.Event(), None, 0

    def load(self):
        """Every file of the site, each the one this Companion was published with."""
        for entry in FILES:
            name, _, want = entry.rpartition(":")
            kept = os.path.join(HOME, "site", *name.split("/"))
            data = slurp(kept)
            if data is None or hashlib.sha256(data).hexdigest() != want:
                data = b""
                try:
                    c, answer = request("GET", "%s/%s?%s" % (SITE, name, want), [], None)
                    data = answer.read()
                    c.close()
                except (OSError, http.client.HTTPException):
                    pass
                if hashlib.sha256(data).hexdigest() != want:
                    raise Ended("Couldn't download the page (%s). Check the connection; if iBridgeX was updated just now, try again in a few minutes." % name,
                                "Non riesco a scaricare la pagina (%s). Controlla la connessione; se iBridgeX è appena stato aggiornato, riprova tra qualche minuto." % name)
                spew(kept, data)
            self.page["/" + name] = data
        self.page["/"] = self.page["/index.html"]

    def listen(self):
        for port in [self.port] if self.port else range(47800, 47820):
            try:
                self.server = Server(("127.0.0.1", port), Page)
                break
            except OSError as e:
                error = e
        else:
            raise error
        self.server.companion, self.port = self, port
        threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.5}, daemon=True).start()

    def url(self):
        return "http://127.0.0.1:%d/%s" % (self.port, self.key)

    def watch(self):
        """iOS takes the sockets of an app it stopped: the listener is made again when it no longer answers."""
        missed, before = 0, time.time()
        while not self.over.wait(3):
            if time.time() - before > 8:
                missed = 0
            missed = 0 if answers(self.url()) else missed + 1
            before = time.time()
            if missed == 2:
                missed = 0
                try:
                    self.server.shutdown()
                    self.server.server_close()
                    self.listen()
                except OSError:
                    pass


def answers(url):
    """The version of the Companion at `url`, if one answers."""
    m = re.fullmatch(r"http://127\.0\.0\.1:([0-9]+)/#?([0-9a-f]+)", url)
    if not m:
        return None
    c = http.client.HTTPConnection("127.0.0.1", int(m[1]), timeout=3)
    try:
        c.request("GET", "/api/hello", headers={"X-Key": m[2]})
        r = c.getresponse()
        return json.loads(r.read())["version"] if r.status == 200 else None
    except (OSError, http.client.HTTPException, ValueError, KeyError):
        return None
    finally:
        c.close()


def stop(url, running):
    """Ends the Companion of another version, so that this one takes its place."""
    port, key = re.fullmatch(r"http://127\.0\.0\.1:([0-9]+)/#?([0-9a-f]+)", url).groups()
    c = http.client.HTTPConnection("127.0.0.1", int(port), timeout=3)
    try:
        c.request("POST", "/api/quit", headers={"X-Key": key})
        c.getresponse().read()
    except (OSError, http.client.HTTPException):
        pass
    finally:
        c.close()
    end = time.monotonic() + 5
    while os.path.exists(running) and time.monotonic() < end:
        time.sleep(0.1)


def main():
    os.makedirs(DATA, mode=0o700, exist_ok=True)
    os.chmod(HOME, 0o700)
    running = os.path.join(HOME, "running")
    there = (slurp(running) or b"").decode("latin-1").strip()
    version = answers(there) if there else None
    if version and version != VERSION:
        stop(there, running)
    elif version:
        say("\niBridgeX is running already: here is its page.\n", "\niBridgeX è già in esecuzione: ecco la sua pagina.\n")
        return show(there)
    say("\niBridgeX Companion %s\n" % VERSION)
    c = Companion()
    try:
        c.load()
        c.listen()
    except Ended as e:
        return say(*("\n" + t + "\n" for t in e.args))
    except OSError as e:
        return say("\nNo free port: %s\n" % e, "\nNessuna porta libera: %s\n" % e)
    spew(running, c.url().encode())
    wifi = network()["wifi"]
    if wifi:
        local_network(wifi["ip"])       # iOS asks for Local Network now, while a-Shell is in front
    threading.Thread(target=c.watch, daemon=True).start()
    say("Running. Leave this window open.\nTo come back to the page, close its\nview and paste the line again in a\nnew window.\n",
        "In funzione. Lascia aperta questa\nfinestra. Per tornare alla pagina,\nincolla di nuovo la riga in una\nnuova finestra.\n")
    if ENV.get("IBRIDGEX_NO_OPEN"):
        say(c.url())
    show(c.url())
    try:
        while not c.over.wait(0.5):
            pass
    except KeyboardInterrupt:
        c.over.set()
    c.server.shutdown()
    c.server.server_close()
    try:
        os.remove(running)
    except OSError:
        pass
    return say("\nStopped.", "\nFermato.")


if __name__ == "__main__":
    main()
