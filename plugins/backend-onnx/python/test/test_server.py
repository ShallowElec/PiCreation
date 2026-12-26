"""server.py as the plugin starts it, beside stand-ins for ONNX Runtime and for tasks.py."""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

SERVER = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "server.py")

STAND_INS = {
    "onnxruntime.py": """
def disable_telemetry_events(): pass
def set_default_logger_severity(level): pass
""",
    # `size` prints, as libraries do; `wait` runs until it is cancelled; `load` has a bad file; `work` lacks memory.
    "tasks.py": """
import threading

class Cancelled(Exception): pass

class BadModel(Exception): pass

class StudioProblem(Exception): pass

def short_of_memory(error):
    return isinstance(error, MemoryError)

class Run:
    def __init__(self, files):
        self.called_off = threading.Event()
    cancelled = property(lambda self: self.called_off.is_set())
    def cancel(self):
        self.called_off.set()

def size(run, p):
    print("a line of a library's own")
    return p["size"]

def wait(run, p):
    run.called_off.wait()
    raise Cancelled()

def load(run, p):
    raise BadModel("decoder.onnx")

def work(run, p):
    raise MemoryError("Unable to allocate 91.6 MiB for an array")

def video(run, p):
    run.progress(0.5, "追踪主体")
    if not p.get("visible"):
        raise StudioProblem("请重新点选")
    return {"fps": 24, "duration": 2, "trajectory": [{"x": 0.5, "y": 0.4, "t": 0}, {"x": 1, "y": 0.6, "t": 1}]}

TASKS = {"size": size, "wait": wait, "load": load, "work": work, "track": video}
""",
}


class Lines(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        for name, text in STAND_INS.items():
            with open(os.path.join(folder.name, name), "w", encoding="utf-8") as file:
                file.write(text)
        command = [sys.executable, "-I", "-B", "-u", "-X", "utf8", shutil.copy(SERVER, folder.name)]
        pipes = {"stdin": subprocess.PIPE, "stdout": subprocess.PIPE, "stderr": subprocess.DEVNULL}
        self.server = subprocess.Popen(command, **pipes, encoding="utf-8")
        self.addCleanup(self.server.communicate)
        self.addCleanup(self.server.kill)

    def ask(self, *requests):
        """What each of `requests`, a method and its params, is answered with, by its place among them."""
        for place, (method, params) in enumerate(requests):
            self.server.stdin.write(json.dumps({"id": place, "method": method, "params": params}) + "\n")
        self.server.stdin.flush()
        answers = [json.loads(self.server.stdout.readline()) for _ in requests]
        return {answer.pop("id"): answer for answer in answers}

    def test_answers_each_request_by_its_id_and_goes_on_after_a_failure(self):
        size = {"model": {}, "size": [640, 480]}
        answers = self.ask(("load", {"model": {}}), ("work", {"model": {}}), ("size", {"model": {}}), ("size", size), ("polish", {}))
        self.assertEqual([answers[place]["error"]["code"] for place in (0, 1, 2, 4)], ["model", "memory", "error", "method"])
        self.assertEqual(answers[3], {"result": {"width": 640, "height": 480}})

    def test_studio_progress_and_answers_belong_to_the_right_job(self):
        for rid, visible in enumerate((False, True)):
            request = {"id": rid, "method": "track", "params": {"model": {}, "visible": visible}}
            self.server.stdin.write(json.dumps(request) + "\n")
            self.server.stdin.flush()
            self.assertEqual(json.loads(self.server.stdout.readline()), {"id": rid, "event": "progress", "fraction": 0.5, "phase": "追踪主体"})
            reply = json.loads(self.server.stdout.readline())
            self.assertEqual(reply["id"], rid)
            if visible:
                self.assertEqual(reply["result"]["trajectory"][-1], {"x": 1, "y": 0.6, "t": 1})
            else:
                self.assertEqual(reply["error"], {"code": "studio", "message": "请重新点选"})

    def test_cancel_ends_the_task_that_runs_and_one_that_waits_for_its_turn(self):
        wait = ("wait", {"model": {}})
        answers = self.ask(wait, wait, ("cancel", {"id": 1}), ("cancel", {"id": 0}), ("size", {"model": {}, "size": [1, 1]}))
        self.assertEqual([answers[place]["error"]["code"] for place in (0, 1)], ["cancelled", "cancelled"])
        self.assertEqual(answers[4], {"result": {"width": 1, "height": 1}})

    @unittest.skipUnless(sys.platform == "linux", "only Linux ends a process when memory runs out")
    def test_is_ended_before_an_engine_when_memory_runs_out(self):
        self.ask(("size", {"model": {}, "size": [1, 1]}))
        with open(f"/proc/{self.server.pid}/oom_score_adj", encoding="ascii") as score:
            self.assertEqual(int(score.read()), 1000)

    def test_exits_when_the_kernel_is_gone_though_a_task_runs(self):
        self.ask(("size", {"model": {}, "size": [1, 1]}))
        self.server.stdin.write(json.dumps({"id": 9, "method": "wait", "params": {"model": {}}}) + "\n")
        self.server.stdin.close()
        self.server.stdin = None
        self.assertEqual(self.server.wait(timeout=30), 0)


if __name__ == "__main__":
    unittest.main()
