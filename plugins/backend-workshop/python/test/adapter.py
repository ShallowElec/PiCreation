"""Trusted, model-free adapter for testing the actual isolated worker process."""

import os
import sys
from contextlib import closing
from pathlib import Path

from PIL import Image

from clips import encode, encoder, frames, probe
from worker import fail, picture, progress


def inspect(p):
    print(p['media'][0])
    os.write(2, p['media'][0].encode())
    if p['ffmpeg']:
        probe(p, p['media'][0])
    if p['spec'].get('action') == 'deny':
        fail(27)
    if p['check']:
        progress(0.125)


def run(p):
    source, directory = p['media'][0], Path(p['dir'])
    action = p['spec'].get('action')
    if action == 'cancel':
        try:
            with closing(frames(p, source)) as images, encoder(p, ['video.webm'], p['fps']) as sink:
                sink.write((next(images),))
                progress(0.5)
                sys.stdin.buffer.read(1)
        finally:
            try:
                os.waitpid(-1, os.WNOHANG)
            except ChildProcessError:
                (directory / 'reaped').touch()
    if p['ffmpeg']:
        return {'outputs': [encode(p, 'video.webm', frames(p, source), p['fps'], audio=source)]}
    if action == 'oom':
        raise MemoryError()
    if action == 'runtime':
        raise RuntimeError(source)
    if action == 'dns':
        import socket
        socket.getaddrinfo('127.0.0.1', 80)
    if action == 'escape':
        return {'outputs': [picture('../source.png', 12, 10)]}
    with Image.open(source) as image:
        image.save(directory / 'result.png')
        result = picture('result.png', *image.size)
    if action == 'wrong-size':
        result['width'] += 1
    if action == 'not-finite':
        return {'outputs': [result], 'studioData': {'x': float('nan')}}
    progress(0.75)
    return {'outputs': [result]}
