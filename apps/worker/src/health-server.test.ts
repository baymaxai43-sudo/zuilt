import { afterEach, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { parsePort, startHealthServer } from './health-server';

let server: Server | null = null;
afterEach(async () => {
  if (server) await new Promise((r) => server!.close(() => r(undefined)));
  server = null;
});

describe('parsePort', () => {
  it('returns undefined when unset or invalid', () => {
    expect(parsePort(undefined)).toBeUndefined();
    expect(parsePort('')).toBeUndefined();
    expect(parsePort('abc')).toBeUndefined();
    expect(parsePort('70000')).toBeUndefined();
  });
  it('parses a valid port', () => {
    expect(parsePort('10000')).toBe(10000);
  });
});

describe('startHealthServer', () => {
  it('does nothing without a port', () => {
    expect(startHealthServer(undefined)).toBeNull();
  });
  it('answers /health with 200 and unknown paths with 404', async () => {
    server = startHealthServer(0);
    await new Promise((r) => server!.once('listening', r));
    const { port } = server!.address() as AddressInfo;
    const ok = await fetch(`http://127.0.0.1:${port}/health`);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ status: 'ok', service: 'worker' });
    const missing = await fetch(`http://127.0.0.1:${port}/nope`);
    expect(missing.status).toBe(404);
  });
});
