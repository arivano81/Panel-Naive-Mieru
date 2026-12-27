#!/usr/bin/env python3
"""HTTPS origin and concurrent SOCKS5 load for the disposable cascade VM."""

import asyncio
import contextlib
from pathlib import Path
import ssl
import sys


ORIGIN = "198.51.100.2"
EXIT_ADDRESS = "198.51.100.1"
HTTPS_PORT = 19443
SOCKS_PORT = 19080
RESPONSE = f"exit={EXIT_ADDRESS}\n".encode()
REQUEST = b"GET / HTTP/1.1\r\nHost: 198.51.100.2\r\n\r\n"


async def respond(reader, writer):
    peer = writer.get_extra_info("peername")[0]
    try:
        while request := await reader.readuntil(b"\r\n\r\n"):
            body = f"{peer}\n".encode() if request.startswith(b"GET /ip ") else f"exit={peer}\n".encode()
            headers = f"HTTP/1.1 200 OK\r\nContent-Length: {len(body)}\r\n\r\n".encode()
            writer.write(headers + body)
            await writer.drain()
    except (asyncio.IncompleteReadError, ConnectionError):
        pass
    finally:
        writer.close()


async def serve(cert, key):
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(cert, key)
    async with await asyncio.start_server(respond, ORIGIN, HTTPS_PORT, ssl=context, backlog=512) as server:
        await server.serve_forever()


async def request(reader, writer):
    writer.write(REQUEST)
    await writer.drain()
    headers = await reader.readuntil(b"\r\n\r\n")
    assert headers.startswith(b"HTTP/1.1 200 OK\r\n"), headers
    body = await reader.readexactly(len(RESPONSE))
    assert body == RESPONSE, body


async def open_tunnel(context):
    reader, writer = await asyncio.open_connection("127.0.0.1", SOCKS_PORT)
    try:
        writer.write(b"\x05\x01\x00")
        await writer.drain()
        assert await reader.readexactly(2) == b"\x05\x00"
        writer.write(b"\x05\x01\x00\x01" + bytes(map(int, ORIGIN.split("."))) + HTTPS_PORT.to_bytes(2, "big"))
        await writer.drain()
        version, status, _, addr_type = await reader.readexactly(4)
        assert (version, status) == (5, 0), (version, status)
        if addr_type == 3:
            addr_length = (await reader.readexactly(1))[0]
        else:
            addr_length = {1: 4, 4: 16}[addr_type]
        await reader.readexactly(addr_length + 2)
        await writer.start_tls(context, server_hostname=ORIGIN)
        await request(reader, writer)
        return reader, writer
    except BaseException:
        writer.close()
        raise


async def exercise(cert, count, stage):
    context = ssl.create_default_context(cafile=cert)
    connections = []
    try:
        # Open in batches to keep backlogs separate from the steady-state limit.
        for start in range(0, count, 32):
            batch = range(start, min(start + 32, count))
            connections.extend(await asyncio.gather(*(open_tunnel(context) for _ in batch)))
        print(f"{count} concurrent HTTPS sessions confirmed through the Mieru Exit", flush=True)
        if stage:
            (stage / "load-ready").touch()
            while not (stage / "load-release").exists():
                await asyncio.sleep(0.25)
            await asyncio.gather(*(request(reader, writer) for reader, writer in connections))
            print(f"All {count} sessions transferred data again after the watchdog checks", flush=True)
    finally:
        for _, writer in connections:
            with contextlib.suppress(ConnectionError):
                writer.close()


if __name__ == "__main__":
    if sys.argv[1] == "serve":
        asyncio.run(serve(*sys.argv[2:]))
    else:
        cert, count, *stage = sys.argv[2:]
        asyncio.run(asyncio.wait_for(exercise(cert, int(count), Path(stage[0]) if stage else None), 150))
