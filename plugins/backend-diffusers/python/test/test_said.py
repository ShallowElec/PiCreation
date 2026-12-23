"""said.py over an error raised as diffusers 0.43's `load_state_dict` raises its own (models/model_loading_utils.py)."""

import importlib.util
import os
import unittest

# The server loads it by its path, as it runs isolated; so does this test.
spec = importlib.util.spec_from_file_location("said", os.path.join(os.path.dirname(os.path.dirname(__file__)), "said.py"))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class SafetensorError(Exception):
    pass


def load_state_dict(file):
    try:
        raise SafetensorError("Error while deserializing header: incomplete metadata, file not fully covered")
    except Exception:
        try:
            b"\x80".decode("utf-8")
        except (UnicodeDecodeError, ValueError):
            raise OSError(f"Unable to load weights from checkpoint file for '{file}' at '{file}'. ")


class Said(unittest.TestCase):
    def test_names_the_error_that_an_error_of_diffusers_came_from(self):
        with self.assertRaises(OSError) as raised:
            load_state_dict("/m/flux.safetensors")
        lines = module.said(raised.exception).split("\n")
        self.assertEqual(lines[0], "OSError: Unable to load weights from checkpoint file for '/m/flux.safetensors' at '/m/flux.safetensors'. ")
        self.assertEqual(lines[-1], "SafetensorError: Error while deserializing header: incomplete metadata, file not fully covered")

    def test_leaves_out_an_error_the_code_left_out(self):
        try:
            try:
                raise KeyError("config")
            except KeyError:
                raise ValueError("no config") from None
        except ValueError as error:
            self.assertEqual(module.said(error), "ValueError: no config")


if __name__ == "__main__":
    unittest.main()
