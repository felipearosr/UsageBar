#!/usr/bin/env python3
"""Measure how `codexbar serve` grows over repeated /cost requests on a synthetic log corpus.

Everything lives in a temporary home: no real logs, accounts or credentials are read. Run it without a network
(for example `podman run --network none`), so the server cannot fetch prices either.

    linux/perf/serve-memory.py --cli .build/release/CodexBarCLI                                          # finish
    linux/perf/serve-memory.py --cli .build/release/CodexBarCLI --request-timeout 1.5 --expect timeout   # time out

A round appends to a few logs, then asks for each provider and window. The windows alternate because a wider one
makes the Claude scan reread every log. Memory is RssAnon + VmSwap of the server, sampled after the round settles.
How long a scan takes depends on the machine: pick a --request-timeout that cuts scans off part way.
"""

import argparse
import json
import os
import pathlib
import re
import shlex
import signal
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone

MODEL_CLAUDE = "claude-sonnet-4-5-20250929"
MODEL_CODEX = "gpt-5"


def stamp(moment):
    return moment.strftime("%Y-%m-%dT%H:%M:%S.") + f"{moment.microsecond // 1000:03d}Z"


def line(value):
    # The scanners look for `"type":"assistant"` byte for byte, as the real logs write it.
    return json.dumps(value, separators=(",", ":")) + "\n"


def claude_line(session, index, moment, padding):
    return line({
        "type": "assistant", "timestamp": stamp(moment), "sessionId": f"session-{session}",
        "requestId": f"req_{session}_{index}", "isSidechain": False,
        "message": {
            "id": f"msg_{session}_{index}", "role": "assistant", "model": MODEL_CLAUDE, "stop_reason": "end_turn",
            "content": [{"type": "text", "text": padding}],
            "usage": {"input_tokens": 10 + index % 7, "cache_creation_input_tokens": 200,
                      "cache_read_input_tokens": 4000, "output_tokens": 50 + index % 11}}})


def codex_line(index, moment):
    total = {"input_tokens": 100 * index, "cached_input_tokens": 40 * index, "output_tokens": 10 * index,
             "total_tokens": 110 * index}
    last = {"input_tokens": 100, "cached_input_tokens": 40, "output_tokens": 10, "total_tokens": 110}
    return line({"type": "event_msg", "timestamp": stamp(moment), "payload": {
        "type": "token_count", "info": {"total_token_usage": total, "last_token_usage": last,
                                        "model": MODEL_CODEX}}})


class Corpus:
    def __init__(self, home, args):
        self.home, self.args = home, args
        self.now = datetime.now(timezone.utc)
        self.claude, self.codex = [], []
        self.appended = 0
        self.codex_responses = {}

    def session_start(self, number, count):
        # Spread the sessions over the last 80 days, so a short window skips most of them.
        return self.now - timedelta(days=80 * number / count, hours=1)

    def build(self):
        padding = "x" * self.args.line_padding
        for number in range(self.args.claude_files):
            path = self.home / ".claude/projects" / f"project-{number % 40}" / f"session-{number}.jsonl"
            path.parent.mkdir(parents=True, exist_ok=True)
            start = self.session_start(number, self.args.claude_files)
            with path.open("w") as out:
                for index in range(self.args.lines):
                    out.write(claude_line(number, index, start + timedelta(seconds=index), padding))
            self.claude.append(path)
        for number in range(self.args.codex_files):
            start = self.session_start(number, self.args.codex_files)
            identity = f"00000000-0000-4000-8000-{number:012d}"
            path = (self.home / ".codex/sessions" / start.strftime("%Y/%m/%d")
                    / f"rollout-{start.strftime('%Y-%m-%dT%H-%M-%S')}-{identity}.jsonl")
            path.parent.mkdir(parents=True, exist_ok=True)
            with path.open("w") as out:
                out.write(line({"type": "session_meta", "timestamp": stamp(start), "payload": {
                    "id": identity, "timestamp": stamp(start), "cwd": "/synthetic"}}))
                out.write(line({"type": "turn_context", "timestamp": stamp(start), "payload": {
                    "model": MODEL_CODEX, "cwd": "/synthetic"}}))
                for index in range(1, self.args.lines + 1):
                    out.write(codex_line(index, start + timedelta(seconds=index)))
            self.codex.append(path)
            self.codex_responses[path] = self.args.lines

    def append(self):
        """One more response in a few logs: the amount of data hardly changes, the logs do."""
        moment = datetime.now(timezone.utc)
        for _ in range(self.args.appends):
            self.appended += 1
            if self.claude:
                slot = self.appended % len(self.claude)
                with self.claude[slot].open("a") as out:
                    out.write(claude_line(slot, self.args.lines + self.appended, moment, "x"))
            if self.codex:
                path = self.codex[self.appended % len(self.codex)]
                self.codex_responses[path] += 1
                with path.open("a") as out:
                    out.write(codex_line(self.codex_responses[path], moment))


def memory_mb(pid):
    status = pathlib.Path(f"/proc/{pid}/status").read_text()
    kilobytes = [int(re.search(rf"^{field}:\s+(\d+)", status, re.M).group(1)) for field in ("RssAnon", "VmSwap")]
    return sum(kilobytes) / 1024


def server_pid(root):
    """The server itself, when a profiler (`--wrap`) sits between it and this script."""
    pids = [root]
    for pid in pids:
        children = pathlib.Path(f"/proc/{pid}/task/{pid}/children")
        pids += [int(child) for child in children.read_text().split()] if children.exists() else []
    for pid in reversed(pids):
        if "CodexBarCLI" in os.path.basename(os.readlink(f"/proc/{pid}/exe")):
            return pid
    return root


def request(port, path):
    """The outcome of one request: `ok`, `timeout`, `empty` (no spend was read), or the server's error."""
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}{path}", timeout=300) as response:
            body = response.read().decode()
    except urllib.error.HTTPError as error:
        body = error.read().decode()
        if error.code == 504:
            return "timeout"
    if "timed out" in body:
        return "timeout"
    rows = json.loads(body)
    rows = rows if isinstance(rows, list) else [rows]
    errors = [row["error"] for row in rows if row.get("error")]
    if errors:
        return f"error: {json.dumps(errors)[:200]}"
    return "ok" if all(row.get("totals", {}).get("totalTokens") for row in rows) else "empty"


def unexpected(rounds, expect):
    """Why these rounds don't measure what was asked for, or None: flat memory means little if nothing was scanned."""
    if expect == "ok":
        bad = [result for results in rounds for result in results if result != "ok"]
        return f"{len(bad)} requests did not finish, the first: {bad[0]}" if bad else None
    if any(result not in ("ok", "timeout") for results in rounds for result in results):
        return "some requests failed instead of timing out"
    idle = sum("timeout" not in results for results in rounds)
    return f"{idle} rounds had no timeout; lower --request-timeout" if idle else None


def slope(values):
    """Least-squares growth per round."""
    middle, mean = (len(values) - 1) / 2, sum(values) / len(values)
    spread = sum((x - middle) ** 2 for x in range(len(values)))
    return sum((x - middle) * (y - mean) for x, y in enumerate(values)) / spread if spread else 0.0


def stop(server):
    """Stops the whole process group and waits for it, before its temporary home is deleted."""
    for sign, patience in ((signal.SIGTERM, 60), (signal.SIGKILL, 10)):
        deadline = time.monotonic() + patience
        try:
            os.killpg(server.pid, sign)
            while time.monotonic() < deadline:
                server.poll()
                os.killpg(server.pid, 0)
                time.sleep(0.1)
        except ProcessLookupError:
            return


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--cli", required=True, type=pathlib.Path)
    parser.add_argument("--rounds", type=int, default=50, help="measured rounds, after the warm-up")
    parser.add_argument("--warmup", type=int, default=5)
    parser.add_argument("--claude-files", type=int, default=300)
    parser.add_argument("--codex-files", type=int, default=60)
    parser.add_argument("--lines", type=int, default=200, help="responses per log")
    parser.add_argument("--line-padding", type=int, default=600, help="bytes of message text per Claude response")
    parser.add_argument("--appends", type=int, default=3, help="logs of each provider that grow each round")
    parser.add_argument("--request-timeout", type=float, default=120)
    parser.add_argument("--expect", choices=["ok", "timeout"], default="ok",
                        help="exit 1 unless every request finishes, or every round has a request that times out")
    parser.add_argument("--providers", default="claude,codex")
    parser.add_argument("--windows", default="1,90")
    parser.add_argument("--settle", type=float, default=0.2, help="seconds to wait after each round")
    parser.add_argument("--wrap", default="", help="command to start the server under, such as a heap profiler")
    parser.add_argument("--max-growth", type=float,
                        help="exit 1 if memory grows by more MB than this per round after the warm-up")
    args = parser.parse_args()

    with tempfile.TemporaryDirectory(prefix="serve-memory-") as directory:
        home = pathlib.Path(directory)
        corpus = Corpus(home, args)
        corpus.build()
        size = sum(path.stat().st_size for path in corpus.claude + corpus.codex) / 1e6
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
        environment = {"PATH": os.environ.get("PATH", ""), "HOME": directory, "CFFIXED_USER_HOME": directory,
                       "CODEX_HOME": str(home / ".codex"), "TZ": "UTC", "LANG": "C.UTF-8"}
        environment |= {key: value for key, value in os.environ.items() if key.startswith("MALLOC_")}
        command = shlex.split(args.wrap) + [
            str(args.cli.resolve()), "serve", "--port", str(port), "--refresh-interval", "0",
            "--request-timeout", str(args.request_timeout)]
        # Its own process group, so that stopping it also stops a server under --wrap.
        with open(home / "serve.log", "w") as log:
            server = subprocess.Popen(command, env=environment, cwd=directory, stdout=log, stderr=log,
                                      start_new_session=True)
        try:
            for _ in range(300):
                if server.poll() is not None:
                    sys.exit(f"serve exited: {(home / 'serve.log').read_text()[-2000:]}")
                try:
                    socket.create_connection(("127.0.0.1", port), timeout=1).close()
                    break
                except OSError:
                    time.sleep(0.1)
            pid = server_pid(server.pid)
            print(f"corpus {size:.0f} MB, request timeout {args.request_timeout:g} s, "
                  f"start {memory_mb(pid):.0f} MB")
            samples, rounds, outcomes = [], [], {}
            for number in range(1, args.warmup + args.rounds + 1):
                corpus.append()
                results = []
                started = time.monotonic()
                for provider in args.providers.split(","):
                    for window in args.windows.split(","):
                        results.append(request(port, f"/cost?provider={provider}&days={window}"))
                elapsed = time.monotonic() - started
                time.sleep(args.settle)
                samples.append(memory_mb(pid))
                rounds.append(results)
                for result in results:
                    outcomes[result] = outcomes.get(result, 0) + 1
                print(f"round {number:3d}: {samples[-1]:7.1f} MB  {elapsed:5.1f} s  {' '.join(results)}", flush=True)
            measured = samples[args.warmup:]
            growth = slope(measured)
            print(f"outcomes: {json.dumps(outcomes)}")
            print(f"after warm-up: {measured[0]:.1f} MB -> {measured[-1]:.1f} MB, {growth:+.2f} MB per round")
        finally:
            stop(server)
    problem = unexpected(rounds[args.warmup:], args.expect)
    if problem:
        sys.exit(f"not a valid measurement: {problem}")
    if args.max_growth is not None and growth > args.max_growth:
        sys.exit(f"memory grows by {growth:.2f} MB per round, more than {args.max_growth:g}")


if __name__ == "__main__":
    main()
