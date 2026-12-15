"""Held parent-side IPC for a separately confined sandbox reference process.

The caller owns confinement, authenticates the executable/source and keeps the
writer lock. This transport does not establish isolation or authorize clearance.
"""
import json
import os
import selectors
import signal
import socket
import subprocess
import time

MAX_FRAME = 65536


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError('Duplicate reference response key')
        result[key] = value
    return result


def validate_request(argv, operation_id, verify_boundary, verify_child, attach_fd, extra_fds, timeout):
    if (not isinstance(operation_id, str) or len(operation_id) != 64 or
            any(c not in '0123456789abcdef' for c in operation_id) or
            not isinstance(argv, tuple) or not argv or
            not all(isinstance(arg, str) and arg for arg in argv) or
            type(attach_fd) is not int or attach_fd < 0 or not isinstance(extra_fds, tuple) or
            any(type(fd) is not int or fd < 0 or fd == attach_fd for fd in extra_fds) or len(set(extra_fds)) != len(extra_fds) or
            not callable(verify_boundary) or not callable(verify_child) or type(timeout) not in (int, float) or
            not 0 < timeout <= 120):
        raise ValueError('Invalid reference IPC request')


def wait_ready(channel, event, deadline, verify_boundary):
    with selectors.DefaultSelector() as selector:
        selector.register(channel, event)
        while True:
            if verify_boundary() is not True:
                raise ValueError('Reference boundary changed')
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise ValueError('Reference IPC timed out')
            if selector.select(min(remaining, 0.1)):
                return


def send_bytes(channel, payload, deadline, verify_boundary):
    while payload:
        wait_ready(channel, selectors.EVENT_WRITE, deadline, verify_boundary)
        payload = payload[channel.send(payload):]


def decode_frame(data, expected):
    if expected is None or len(data) != expected + 4:
        raise ValueError('Reference IPC ended early')
    return json.loads(data[4:], object_pairs_hook=unique_object)


def receive_frame(channel, deadline, verify_boundary):
    data = bytearray()
    expected = None
    while True:
        wait_ready(channel, selectors.EVENT_READ, deadline, verify_boundary)
        part = channel.recv(MAX_FRAME + 5 - len(data))
        if not part:
            return decode_frame(data, expected)
        data.extend(part)
        if expected is None and len(data) >= 4:
            expected = int.from_bytes(data[:4], 'big')
            if expected > MAX_FRAME:
                raise ValueError('Reference response too large')
        if expected is not None and len(data) > expected + 4:
            raise ValueError('Unexpected reference response data')


def await_process(process, deadline, verify_boundary):
    while process.poll() is None:
        if time.monotonic() >= deadline or verify_boundary() is not True:
            raise ValueError('Reference process did not finish safely')
        time.sleep(0.05)
    if process.returncode != 0 or verify_boundary() is not True:
        raise ValueError('Reference process failed')


def exchange(*, argv, operation_id, request, verify_boundary, verify_child, attach_fd, extra_fds=(), timeout=30):
    validate_request(argv, operation_id, verify_boundary, verify_child, attach_fd, extra_fds, timeout)
    if verify_boundary() is not True:
        raise ValueError('Reference boundary unavailable')
    payload = json.dumps({'operationId': operation_id, 'request': request}, separators=(',', ':'), allow_nan=False).encode()
    if len(payload) > MAX_FRAME:
        raise ValueError('Reference request too large')
    parent, child = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
    process = None
    try:
        process = subprocess.Popen((*argv, str(attach_fd), str(child.fileno())), pass_fds=(child.fileno(), attach_fd, *extra_fds),
                                   stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                   stderr=subprocess.DEVNULL, close_fds=True, start_new_session=True,
                                   env={'PATH': '/usr/bin:/bin', 'HOME': '/nonexistent', 'LC_ALL': 'C'})
        child.close()
        parent.setblocking(False)
        deadline = time.monotonic() + timeout
        wait_ready(parent, selectors.EVENT_READ, deadline, verify_boundary)
        if (parent.recv(2) != b'A' or process.poll() is not None or
                verify_child(process.pid, attach_fd) is not True or process.poll() is not None):
            raise ValueError('Reference child attachment unverified')
        send_bytes(parent, b'G' + len(payload).to_bytes(4, 'big') + payload, deadline, verify_boundary)
        parent.shutdown(socket.SHUT_WR)
        result = receive_frame(parent, deadline, verify_boundary)
        if (not isinstance(result, dict) or set(result) != {'operationId', 'result'} or
                result['operationId'] != operation_id):
            raise ValueError('Reference response mismatch')
        await_process(process, deadline, verify_boundary)
        return result['result']
    finally:
        parent.close()
        child.close()
        if process is not None and process.poll() is None:
            os.killpg(process.pid, signal.SIGKILL)
            try:
                process.wait(timeout=2)
            except subprocess.TimeoutExpired as exc:
                raise ValueError('Reference cleanup uncertain') from exc


if __name__ == '__main__':
    raise SystemExit('Reference IPC is held until a trusted isolated launcher is installed.')
