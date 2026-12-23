"""Pull JSON requests from one MausBot queue and run a locally approved Python file."""
import argparse
import base64
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid


class NoRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class DeliveryError(Exception):
    pass


class Worker:
    def __init__(self, config):
        self.url = config["url"]
        parsed = urllib.parse.urlsplit(self.url)
        local = parsed.hostname in ("127.0.0.1", "::1") and parsed.scheme == "http"
        if (not parsed.hostname or parsed.username is not None or parsed.query or parsed.fragment
                or not re.fullmatch(r"/hooks/queues/[0-9a-f-]{36}", parsed.path)
                or not (local or parsed.scheme == "https")):
            raise ValueError("Expected the queue HTTPS endpoint or a loopback test URL")
        self.token = config["worker"]
        self.script = Path(config["script"]).resolve(strict=True)
        self.folder = Path(config["folder"]).resolve(strict=True)
        self.digest = config["sha256"]
        if not self.folder.is_dir() or not re.fullmatch(r"[a-f0-9]{64}", self.digest):
            raise ValueError("Expected a working directory and approved script hash")
        self.client = urllib.request.build_opener(NoRedirects())

    def post(self, operation, data):
        request = urllib.request.Request(
            self.url + "/" + operation, data=json.dumps(data).encode(),
            headers={"Content-Type": "application/json", "Authorization": "Bearer " + self.token})
        for attempt in range(4):
            try:
                with self.client.open(request, timeout=15) as response:
                    return json.loads(response.read(512 * 1024))
            except urllib.error.HTTPError as error:
                if error.code not in (429, 500, 502, 503, 504):
                    raise DeliveryError("Queue refused " + operation + " (HTTP %d)" % error.code) from None
            except (OSError, http.client.HTTPException, ValueError):
                pass
            if attempt < 3:
                time.sleep(2 ** attempt)
        raise DeliveryError("No confirmation for " + operation)

    def execute(self, source, job):
        body = base64.b64decode(job["body"], validate=True)
        if job["expiresAt"] / 1000 - time.time() < 360:
            return "review"
        env = {name: os.environ[name] for name in ("SYSTEMROOT", "WINDIR") if name in os.environ}
        env["MAUSBOT_JOB_ID"] = str(uuid.UUID(job["id"]))
        with tempfile.TemporaryDirectory() as temp:
            approved = Path(temp, "approved.py")
            approved.write_bytes(source)
            result = subprocess.run(
                [sys.executable, "-I", "-B", str(approved)], cwd=self.folder,
                input=body, env=env, timeout=300, check=False,
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        return {0: "done", 75: "retry"}.get(result.returncode, "review")

    def once(self):
        source = self.script.read_bytes()
        if hashlib.sha256(source).hexdigest() != self.digest:
            raise DeliveryError("Script changed. Review it before updating its approved hash.")
        claim = str(uuid.uuid4())
        job = self.post("claim", {"claimId": claim})
        if job["status"] != "claimed":
            return job["status"]
        try:
            action = self.execute(source, job)
        except (OSError, ValueError, subprocess.TimeoutExpired):
            action = "review"
        result = self.post("finish", {"id": job["id"], "claimId": claim, "action": action})
        return result["status"]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("config", type=Path)
    parser.add_argument("--once", action="store_true")
    args = parser.parse_args()
    if os.name == "posix":
        os.umask(0o077)
        if args.config.stat().st_mode & 0o077:
            parser.error("Restrict the configuration to its owner (chmod 600).")
    worker = Worker(json.loads(args.config.read_text(encoding="utf-8")))
    previous = None
    while True:
        try:
            status = worker.once()
        except DeliveryError as error:
            print(str(error), file=sys.stderr, flush=True)
            if args.once:
                return 1
            time.sleep(30)
            continue
        if status != previous or status == "done":
            print(status, flush=True)
            previous = status
        if args.once:
            return 2 if status == "review" else 0
        if status != "done":
            time.sleep(30 if status in ("paused", "review") else 5)


if __name__ == "__main__":
    sys.exit(main())
