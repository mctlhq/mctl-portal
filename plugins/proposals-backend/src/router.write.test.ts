import express from 'express';
import { AddressInfo } from 'net';
import { GitopsClient, readStatusRecord } from './gitops-client';
import { ACCEPT_REFUSAL, createRouter } from './router';

const STATUS_FILE = `status: proposed
updated_at: '2026-01-01T00:00:00Z'
updated_by: mctl-agents[bot]
control:
  requires_human_approval: true
source:
  type: github_issue
  issue: 7
approved_window: 2026-01-02T03:04:05Z
`;

async function decide(action: 'accept' | 'reject') {
  const writeStatus = jest.fn(async () => {});
  const gitops = {
    getStatusForWrite: async () => ({
      status: 'proposed' as const,
      sha: 'abc',
      record: readStatusRecord(STATUS_FILE),
    }),
    writeStatus,
  } as unknown as GitopsClient;
  const app = express().use(
    createRouter({
      gitops,
      logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() } as any,
      httpAuth: { credentials: async () => ({}) } as any,
      userInfo: {
        getUserInfo: async () => ({
          ownershipEntityRefs: ['group:default/admins-owners', 'user:default/alice'],
        }),
      } as any,
    }),
  );
  const server = app.listen(0);
  try {
    const { port } = server.address() as AddressInfo;
    const res = await fetch(
      `http://127.0.0.1:${port}/proposals/mctl-api/issue-7/${action}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ notes: 'no longer needed' }),
      },
    );
    return { status: res.status, body: (await res.json()) as any, writeStatus };
  } finally {
    server.close();
  }
}

describe('proposal decisions', () => {
  it('refuses accept and writes nothing', async () => {
    const { status, body, writeStatus } = await decide('accept');
    expect(status).toBe(409);
    expect(body.error).toBe(ACCEPT_REFUSAL);
    expect(writeStatus).not.toHaveBeenCalled();
  });

  it('keeps every other field of the status file on reject', async () => {
    const { status, writeStatus } = await decide('reject');
    expect(status).toBe(200);
    expect((writeStatus.mock.calls[0] as unknown[])[2]).toMatchObject({
      status: 'rejected',
      updated_by: 'alice',
      notes: 'no longer needed',
      control: { requires_human_approval: true },
      source: { type: 'github_issue', issue: 7 },
      approved_window: '2026-01-02T03:04:05Z',
    });
  });

  it('does not rewrite a status file it cannot read', () => {
    expect(() => readStatusRecord(':::not yaml:::\n  - [')).toThrow(/cannot be read/);
    expect(() => readStatusRecord('- a\n- b\n')).toThrow(/cannot be read/);
  });
});
