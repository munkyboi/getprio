"""Held parent-side reference PG attestation protocol.

The authenticated caller must hold the lock, own cgroup cleanup, and implement
verify_server with pidfd, cgroup, namespace, PGDATA and listener checks. An ACK
is point-in-time evidence and never authorizes marker clearance by itself.
"""
import json
import re
import selectors
import socket
import time

LIMIT = 4096


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError('Duplicate reference attestation field')
        result[key] = value
    return result


def ready(channel, event, deadline, verify_boundary):
    with selectors.DefaultSelector() as selector:
        selector.register(channel, event)
        while True:
            if verify_boundary() is not True:
                raise ValueError('Reference boundary changed')
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise ValueError('Reference attestation timed out')
            if selector.select(min(remaining, 0.1)):
                return


def frame_size(data, expected):
    if expected is None and len(data) >= 4:
        expected = int.from_bytes(data[:4], 'big')
        if expected > LIMIT:
            raise ValueError('Reference attestation too large')
    if expected is not None and len(data) > expected + 4:
        raise ValueError('Unexpected reference attestation data')
    return expected


def read_request(channel, deadline, verify_boundary):
    data = bytearray()
    expected = None
    while True:
        ready(channel, selectors.EVENT_READ, deadline, verify_boundary)
        part = channel.recv(LIMIT + 5 - len(data))
        if not part:
            if expected is None or len(data) != expected + 4:
                raise ValueError('Invalid reference attestation frame')
            return bytes(data[4:])
        data.extend(part)
        expected = frame_size(data, expected)


def approve(channel, operation_id, verify_boundary, verify_server, timeout=10):
    if (not isinstance(channel, socket.socket) or channel.family != socket.AF_UNIX or
            channel.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) != socket.SOCK_STREAM or not isinstance(operation_id, str) or
            not re.fullmatch(r'[a-f0-9]{64}', operation_id, re.ASCII) or
            not callable(verify_boundary) or not callable(verify_server) or
            type(timeout) not in (int, float) or not 0 < timeout <= 30):
        raise ValueError('Invalid reference attestation request')
    channel.setblocking(False)
    deadline = time.monotonic() + timeout
    try:
        raw = read_request(channel, deadline, verify_boundary)
        value = json.loads(raw.decode('utf8'), object_pairs_hook=unique_object)
        if (not isinstance(value, dict) or set(value) != {'operationId', 'pid', 'startTime'} or
                value['operationId'] != operation_id or type(value['pid']) is not int or not 1 < value['pid'] <= 2147483647 or
                not isinstance(value['startTime'], str) or not re.fullmatch(r'[1-9]\d{0,19}', value['startTime'], re.ASCII) or
                json.dumps(value, separators=(',', ':'), ensure_ascii=True).encode() != raw):
            raise ValueError('Invalid reference attestation identity')
        # The caller's verifier must itself use bounded operations; this
        # deadline also rejects results that arrive after the budget.
        if (verify_boundary() is not True or verify_server(value) is not True or
                verify_boundary() is not True or verify_server(value) is not True or time.monotonic() >= deadline or
                json.dumps(value, separators=(',', ':'), ensure_ascii=True).encode() != raw):
            raise ValueError('Reference server unverified')
        ready(channel, selectors.EVENT_WRITE, deadline, verify_boundary)
        if channel.send(b'G') != 1:
            raise ValueError('Reference attestation response failed')
        channel.shutdown(socket.SHUT_WR)
        return value
    finally:
        channel.close()


if __name__ == '__main__':
    raise SystemExit('Reference attestation is held until its authenticated caller is installed.')
