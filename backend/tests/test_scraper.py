"""The scraper must never reach an internal address, however it is sent there."""
import asyncio
import socket
from http.server import BaseHTTPRequestHandler, HTTPServer
from threading import Thread

import pytest

import scraper


@pytest.fixture
def site():
    """A local server standing in for public sites. Records the Host of each request."""
    hosts = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            hosts.append(self.headers["Host"])
            if self.path.startswith("/to/"):
                self.send_response(302)
                self.send_header("Location", self.path[len("/to/"):])
                self.end_headers()
                return
            self.send_response(200)
            self.send_header("Content-Type", "text/html")
            self.end_headers()
            self.wfile.write(b"<title>Reached</title><p>body</p>")

        def log_message(self, *args):
            pass

    server = HTTPServer(("127.0.0.1", 0), Handler)
    Thread(target=server.serve_forever, daemon=True).start()
    server.hosts = hosts
    yield server
    server.shutdown()
    server.server_close()


@pytest.fixture
def public_test_hosts(monkeypatch):
    """Treat *.test names as public sites served by the local server."""
    real = scraper.resolve_public_ip

    async def resolve(url):
        if scraper.urlparse(url).hostname.endswith(".test"):
            return "127.0.0.1"
        return await real(url)

    monkeypatch.setattr(scraper, "resolve_public_ip", resolve)


def scrape(url):
    return asyncio.run(scraper.scrape_url(url))["title"]


@pytest.mark.parametrize("url", [
    "http://127.0.0.1/", "http://localhost/", "http://10.0.0.1/", "http://192.168.1.1/",
    "http://169.254.169.254/latest/meta-data/", "http://100.64.0.1/", "http://0.0.0.0/",
    "http://[::1]/", "http://[::ffff:127.0.0.1]/", "file:///etc/passwd", "http:///nohost",
])
def test_internal_addresses_are_refused(url):
    assert asyncio.run(scraper.resolve_public_ip(url)) is None


def test_public_address_is_allowed():
    assert asyncio.run(scraper.resolve_public_ip("https://93.184.215.14/")) == "93.184.215.14"


def test_host_with_any_internal_address_is_refused(monkeypatch):
    monkeypatch.setattr(socket, "getaddrinfo", lambda *a, **k: [
        (2, 1, 6, "", ("93.184.215.14", 0)), (2, 1, 6, "", ("10.0.0.1", 0)),
    ])
    assert asyncio.run(scraper.resolve_public_ip("https://example.com/")) is None


def test_redirect_to_an_internal_address_is_blocked(site, public_test_hosts):
    port = site.server_port
    assert scrape(f"http://evil.test:{port}/to/http://127.0.0.1:{port}/secret") == ""
    assert site.hosts == [f"evil.test:{port}"]  # the internal hop was never requested


def test_ordinary_redirects_still_work(site, public_test_hosts):
    port = site.server_port
    assert scrape(f"http://a.test:{port}/to/http://b.test:{port}/page") == "Reached"
    assert site.hosts == [f"a.test:{port}", f"b.test:{port}"]


def test_relative_redirect_stays_on_the_same_host(site, public_test_hosts):
    port = site.server_port
    assert scrape(f"http://a.test:{port}/to//page") == "Reached"
    assert site.hosts == [f"a.test:{port}"] * 2


def test_redirect_loop_gives_up(site, monkeypatch, public_test_hosts):
    port = site.server_port
    url = f"http://a.test:{port}/to/" * 10
    assert scrape(url) == ""
    assert len(site.hosts) == scraper.MAX_REDIRECTS + 1
