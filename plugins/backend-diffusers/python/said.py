"""
What an error said, with the errors it came from: diffusers answers any failed read of a weights file with "Unable to
load weights from checkpoint file", and only the error before that one says whether the file is cut short, gone or too
large for the memory.
"""


def said(error):
    """`error` as `Type: its words`, and below it each error it was raised from or while handling."""
    lines = []
    while error is not None:
        lines.append(f"{type(error).__name__}: {error}")
        error = error.__cause__ or (None if error.__suppress_context__ else error.__context__)
    return "\n".join(lines)
