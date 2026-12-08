import { decidePageUrl, proposalContentDigest } from './gitops-client';

const STATUS = `status: proposed
control:
  requires_human_approval: true
source:
  type: github_issue
  repo: mctlhq/.github
  issue: 457
`;

describe('proposalContentDigest', () => {
  // Computed with content_digest_of in mctl-agents. A difference would make
  // the decide page refuse every link.
  it('matches the mctl-agents digest', () => {
    const files = new Map([
      ['requirements.md', Buffer.from('# Req — тест\n', 'utf-8')],
      ['design.md', Buffer.from('d')],
      ['tasks.md', Buffer.from('')],
    ]);
    expect(proposalContentDigest(files)).toBe(
      'sha256:191c76bb911d98b1ebb504a314de1063d8fc313747572a523e923fad90967418',
    );
  });
});

describe('decidePageUrl', () => {
  const digest = `sha256:${'a'.repeat(64)}`;

  it('links the DevLoop of the issue with the content digest', () => {
    expect(decidePageUrl('https://api.example/', STATUS, digest)).toBe(
      `https://api.example/devloop/decide/dev-loop-mctlhq-.github-457?xd=sha256%3A${'a'.repeat(64)}`,
    );
  });

  it.each([
    ['no base URL', undefined, STATUS],
    ['a plain http base URL', 'http://api.example', STATUS],
    ['an accepted proposal', 'https://api.example', STATUS.replace('proposed', 'accepted')],
    ['no approval required', 'https://api.example', STATUS.replace('true', 'false')],
    ['no issue source', 'https://api.example', 'status: proposed\ncontrol:\n  requires_human_approval: true\n'],
    ['an odd repository', 'https://api.example', STATUS.replace('mctlhq/.github', 'a/b/../c')],
    ['an unreadable file', 'https://api.example', '- ['],
  ])('offers nothing for %s', (_name, base, status) => {
    expect(decidePageUrl(base, status, digest)).toBeUndefined();
  });
});
