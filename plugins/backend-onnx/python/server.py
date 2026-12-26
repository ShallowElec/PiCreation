"""
Runs small ONNX models on the processor for the PiCreation ONNX Runtime plugin: one request after another, in the order
they came, with the model used last kept in memory between them.

The protocol is one JSON object per line: requests `{id, method, params}` on stdin; on stdout answers `{id, result}` or
`{id, error: {code, message}}`. stdout carries nothing else, so whatever the libraries print goes to stderr, which the
kernel writes to the app's log. The server exits when stdin closes, as it does when the kernel is gone.

Methods: the tasks of tasks.py, whose `model` is the model's files by part and the rest what the task takes, each
answered with picture or video metadata; `cancel {id}`, which ends a task in the middle, or before it starts.
For studio runs, `{id, event: "progress", fraction, phase}` reports the work on each frame before the final answer.
"""

import json
import os
import queue
import sys
import threading
import traceback

# The protocol gets its own copy of stdout; fd 1 then points at stderr, so stray prints never break a line.
protocol = os.fdopen(os.dup(1), "w", buffering=1, encoding="utf-8")
os.dup2(2, 1)
sys.stdout = sys.stderr
# The server runs isolated (-I), so its own folder is not on the module path.
sys.path.append(os.path.dirname(os.path.abspath(__file__)))

# Out of memory, Linux ends the process that holds the most, each point of its score counting as a thousandth of all
# memory. That is often the engine making someone's picture on the GPU, which systemd may have started at 200. This one is
# quick to start again, so it takes the highest score. Where the system does not allow that, the tasks run all the same.
if sys.platform == "linux":
    try:
        with open("/proc/self/oom_score_adj", "w", encoding="ascii") as score:
            score.write("1000")
    except OSError:
        pass

import onnxruntime  # noqa: E402
import tasks  # noqa: E402

# Microsoft's builds for Windows record what they run in the system's telemetry unless told not to.
onnxruntime.disable_telemetry_events()
# Warnings are for whoever exported a model, such as that part of its graph is of no use.
onnxruntime.set_default_logger_severity(3)

write_lock = threading.Lock()


def send(message):
    with write_lock:
        protocol.write(json.dumps(message, ensure_ascii=False) + "\n")


# The requests not answered yet, by id, and those waiting for their turn.
open_runs = {}
waiting = queue.Queue()


def answered(run, task, params):
    """A picture's size, a video's metadata, or why neither was made."""
    try:
        if run.cancelled:
            raise tasks.Cancelled()
        result = task(run, params)
        if run.cancelled:
            raise tasks.Cancelled()
        if isinstance(result, dict):
            return {"result": result}
        width, height = result
        return {"result": {"width": width, "height": height}}
    except tasks.Cancelled:
        return {"error": {"code": "cancelled", "message": "cancelled"}}
    except tasks.StudioProblem as error:
        return {"error": {"code": "studio", "message": str(error)}}
    except Exception as error:  # noqa: BLE001 - whatever failed, the caller is waiting for this request's answer
        # For the log: the person is told in words of the plugin's own.
        traceback.print_exc()
        code = "memory" if tasks.short_of_memory(error) else "model" if isinstance(error, tasks.BadModel) else "error"
        return {"error": {"code": code, "message": f"{type(error).__name__}: {error}"}}


def work():
    while True:
        rid, run, task, params = waiting.get()
        answer = answered(run, task, params)
        del open_runs[rid]
        send({"id": rid, **answer})


def main():
    threading.Thread(target=work, daemon=True).start()
    for line in sys.stdin:
        request = json.loads(line)
        rid, method, params = request["id"], request["method"], request["params"]
        if method in tasks.TASKS:
            run = open_runs[rid] = tasks.Run(params.pop("model"))
            run.progress = lambda fraction, phase, rid=rid: send({"id": rid, "event": "progress", "fraction": fraction, "phase": phase})
            waiting.put((rid, run, tasks.TASKS[method], params))
        elif method == "cancel":
            run = open_runs.get(params["id"])
            if run:
                run.cancel()
            send({"id": rid, "result": {}})
        else:
            send({"id": rid, "error": {"code": "method", "message": f"unknown method {method}"}})
    # FFmpeg may be blocked on a pipe to a task the kernel stopped watching.
    for run in tuple(open_runs.values()):
        run.cancel()
    os._exit(0)


if __name__ == "__main__":
    main()
