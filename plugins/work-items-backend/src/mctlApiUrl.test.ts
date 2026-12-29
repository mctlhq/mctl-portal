import { ConfigReader } from '@backstage/config';
import express from 'express';
import { AddressInfo } from 'net';
import { readMctlApiUrl, unavailableHandler } from './mctlApiUrl';

const read = (baseUrl?: string) =>
  readMctlApiUrl(
    new ConfigReader(baseUrl === undefined ? {} : { a: { baseUrl } }),
    'a.baseUrl',
  );

describe('readMctlApiUrl', () => {
  it('has no default for an unset key', () => {
    expect(read()).toEqual({ error: 'a.baseUrl is required and unset' });
  });

  it.each(['', 'not a url', 'http://api.mctl.ai', 'http://mctl-api:8080', 'http://svc.cluster.local.example.com', 'ftp://localhost'])(
    'refuses %p',
    value => {
      expect(read(value).baseUrl).toBeUndefined();
      expect(read(value).error).toBeDefined();
    },
  );

  it.each([
    'http://mctl-api.mctl-api.svc.cluster.local:8080',
    'http://localhost:8080',
    'http://127.0.0.1:8080',
    'https://api.example.test',
  ])('accepts %p', value => {
    expect(read(value)).toEqual({ baseUrl: value });
  });
});

describe('unavailableHandler', () => {
  it('answers 503 on every route but /health', async () => {
    const app = express().use(unavailableHandler('x_unconfigured', 'off'));
    const server = app.listen(0);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const data = await fetch(`${base}/domains`, { method: 'POST' });
      expect(data.status).toBe(503);
      expect(await data.json()).toEqual({ error: 'off', code: 'x_unconfigured' });
      expect((await fetch(`${base}/health`)).status).toBe(200);
    } finally {
      server.close();
    }
  });
});
