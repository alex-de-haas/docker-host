"""Synthetic private localCommand service for the storage-layout acceptance fixture."""
import hashlib
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import urllib.request

data = Path(os.environ.get("HOSTY_APP_DATA_DIR") or os.environ["MODELS"])
models = Path(os.environ["MODELS"]) / "models"
models.mkdir(parents=True, exist_ok=True)
weight = models / "fixture.bin"
payload = hashlib.shake_256(b"storage-layout-weight").digest(1024 * 1024)
desired = data / "settings" / "wanted.json"
if not weight.exists() and desired.is_file() and json.loads(desired.read_text())["wanted"]:
    weight.write_bytes(payload)
if os.environ.get("FIXTURE_FAIL_AFTER_WRITING_WEIGHT") == "1":
    assert weight.read_bytes() == payload, "Candidate did not see the migrated model."
    with weight.open("wb") as stream:
        stream.write(b"retained candidate model output")
        stream.flush()
        os.fsync(stream.fileno())
    raise SystemExit(38)
busy = False
app_id = os.environ["HOSTY_APP_ID"]
core = os.environ["HOSTY_CORE_ORIGIN"] + "/api/internal/apps/" + app_id

def service_request(suffix, body):
    request = urllib.request.Request(core + suffix, data=json.dumps(body).encode(), headers={
        "Authorization": "Bearer " + os.environ["HOSTY_APP_SERVICE_TOKEN"], "Content-Type": "application/json"})
    with urllib.request.urlopen(request, timeout=10) as response:
        return json.load(response)

def stamp():
    if not weight.is_file() or weight.is_symlink() or weight.stat().st_nlink != 1 or weight.read_bytes() != payload:
        return None
    stat = weight.stat()
    return [stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns]

class Owner(BaseHTTPRequestHandler):
    def reply(self, status, body):
        raw = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        if self.path == "/health":
            return self.reply(200, {"models": str(models), "installed": stamp() is not None, "busy": busy, "pid": os.getpid()})
        self.reply(404, {})

    def do_POST(self):
        global busy
        length = int(self.headers.get("Content-Length", 0))
        if length > 16384:
            return self.reply(413, {})
        raw = self.rfile.read(length)
        if self.path.startswith("/fixture/") and self.headers.get("X-Fixture-Key") != os.environ["FIXTURE_TEST_KEY"]:
            return self.reply(403, {})
        if self.path == "/fixture/busy":
            busy = json.loads(raw)["busy"]
            return self.reply(200, {"busy": busy})
        if self.path == "/fixture/checkpoint":
            return self.reply(200, service_request("/backups", {"note": "Fixture owner checkpoint"}))
        actions = {"/storage/preview": "preview", "/storage/apply": "apply"}
        action = actions.get(self.path)
        token = self.headers.get("Authorization", "")
        if not action or not token.startswith("Bearer hosty_provider.2."):
            return self.reply(401, {})
        actor = service_request("/provider/introspect-v2", {"token": token[7:], "kind": "storage-maintenance", "key": "default",
            "operation": action, "method": "POST", "path": "/" + action, "bodyHash": hashlib.sha256(raw).hexdigest()})
        body = json.loads(raw)
        if actor["hostRole"] != "host.admin" or not {"weights", "recoverable"}.issubset(actor["resourceIds"]) or body["groupId"] != "weights":
            return self.reply(403, {})
        if busy:
            return self.reply(409, {"error": {"code": "storage_busy", "message": "Fixture owner is busy."}})
        observed = stamp()
        digest = hashlib.sha256(json.dumps([actor["principalId"], body["installationId"], observed]).encode()).hexdigest()
        if action == "preview":
            return self.reply(200, {"groupId": "weights", "planDigest": digest, "eligibleFiles": int(observed is not None),
                                    "eligibleBytes": len(payload) if observed else 0})
        if digest != body["planDigest"] or not observed:
            return self.reply(409, {"error": {"code": "storage_preview_changed", "message": "Fixture weight changed."}})
        weight.unlink()
        self.reply(200, {"groupId": "weights", "requestId": body["requestId"], "removedFiles": 1,
                         "removedBytes": len(payload), "skippedFiles": 0})

    def log_message(self, *args):
        pass

HTTPServer(("127.0.0.1", int(os.environ["HOSTY_PORT_HTTP"])), Owner).serve_forever()
