import { LoggerService } from '@backstage/backend-plugin-api';
import {
  ScmIntegrations,
  DefaultGithubCredentialsProvider,
} from '@backstage/integration';
import { Config } from '@backstage/config';
import { CORE_SCHEMA, dump as yamlDump, load as yamlLoad } from 'js-yaml';
import {
  ProposalDetail,
  ProposalDocuments,
  ProposalStatus,
  ProposalSummary,
  StatusYaml,
} from './types';

export interface GitopsClientOptions {
  org: string;
  repo: string;
  branch: string;
  basePath: string;
  integrations: ScmIntegrations;
  credentialsProvider: DefaultGithubCredentialsProvider;
  logger: LoggerService;
}

interface ContentItem {
  type: 'file' | 'dir' | 'symlink' | 'submodule';
  name: string;
  path: string;
  sha: string;
  size: number;
}

interface FileContent {
  type: 'file';
  encoding: 'base64';
  content: string;
  sha: string;
  path: string;
}

const DOC_FILES = [
  'requirements.md',
  'design.md',
  'tasks.md',
  'proposed-content.md',
] as const;

const VALID_STATUSES: ReadonlySet<ProposalStatus> = new Set([
  'proposed',
  'accepted',
  'in-progress',
  'implemented',
  'rejected',
]);

/** Thrown when a `.status.yaml` write loses a race with a concurrent writer. */
export class GitopsConflictError extends Error {}

/**
 * Parse a raw `.status.yaml` blob. Unknown/malformed `status` values (typos,
 * manual edits, a future schema) and unparseable YAML both fall back to
 * `proposed` rather than propagating an arbitrary string to the frontend's
 * status-to-color map or throwing out of a read path.
 */
export function parseStatusYaml(raw: string): StatusYaml {
  let parsed: Partial<StatusYaml> | undefined | null;
  try {
    parsed = yamlLoad(raw) as Partial<StatusYaml> | undefined | null;
  } catch {
    return { status: 'proposed' };
  }
  if (!parsed || typeof parsed !== 'object') {
    return { status: 'proposed' };
  }
  const status = VALID_STATUSES.has(parsed.status as ProposalStatus)
    ? (parsed.status as ProposalStatus)
    : 'proposed';
  return {
    status,
    updated_at: parsed.updated_at,
    updated_by: parsed.updated_by,
    pr: parsed.pr,
    notes: parsed.notes,
  };
}

/**
 * The whole mapping of a `.status.yaml` that is about to be rewritten. The
 * agents keep `control`, `approval`, `source` and more in it, so a write must
 * carry them over; a file that cannot be read as a mapping is not rewritten.
 * CORE_SCHEMA keeps timestamps as the strings they were.
 */
export function readStatusRecord(raw: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = yamlLoad(raw, { schema: CORE_SCHEMA });
  } catch {
    parsed = undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new GitopsConflictError(
      '.status.yaml cannot be read; fix it in mctl-gitops before deciding',
    );
  }
  return parsed as Record<string, unknown>;
}

/**
 * Wraps GitHub REST API calls for the proposals workflow.
 *
 * Auth uses Backstage's standard ScmIntegrations + DefaultGithubCredentialsProvider,
 * so the same configuration that powers catalog discovery (static token in
 * `integrations.github[0].token` for local dev, GitHub App for production) is
 * reused — no new secret needed.
 */
export class GitopsClient {
  private readonly apiBase: string;
  private readonly repoUrl: string;

  constructor(private readonly opts: GitopsClientOptions) {
    const integration = opts.integrations.github.byUrl(
      `https://github.com/${opts.org}/${opts.repo}`,
    );
    if (!integration) {
      throw new Error(
        `No GitHub integration found for ${opts.org}/${opts.repo}. ` +
          'Configure integrations.github in app-config.yaml.',
      );
    }
    this.apiBase =
      integration.config.apiBaseUrl ?? 'https://api.github.com';
    this.repoUrl = `https://github.com/${opts.org}/${opts.repo}`;
  }

  private async authHeaders(): Promise<Record<string, string>> {
    const creds = await this.opts.credentialsProvider.getCredentials({
      url: this.repoUrl,
    });
    return {
      ...(creds.headers ?? {}),
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    };
  }

  private async getContent(path: string): Promise<ContentItem[] | null> {
    const headers = await this.authHeaders();
    const url = `${this.apiBase}/repos/${this.opts.org}/${this.opts.repo}/contents/${path}?ref=${this.opts.branch}`;
    const res = await fetch(url, { headers });
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new Error(
        `GitHub API ${res.status} on GET ${path}: ${await res.text()}`,
      );
    }
    const body = (await res.json()) as ContentItem[] | ContentItem;
    return Array.isArray(body) ? body : [body];
  }

  private async getFile(
    path: string,
  ): Promise<{ content: string; sha: string } | null> {
    const headers = await this.authHeaders();
    const url = `${this.apiBase}/repos/${this.opts.org}/${this.opts.repo}/contents/${path}?ref=${this.opts.branch}`;
    const res = await fetch(url, { headers });
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new Error(
        `GitHub API ${res.status} on GET ${path}: ${await res.text()}`,
      );
    }
    const body = (await res.json()) as FileContent;
    if (body.type !== 'file' || body.encoding !== 'base64') {
      throw new Error(`Unexpected GitHub content shape for ${path}`);
    }
    const decoded = Buffer.from(body.content, 'base64').toString('utf-8');
    return { content: decoded, sha: body.sha };
  }

  /** List all `<service>/proposals/<slug>` pairs under `basePath`. */
  async listProposals(): Promise<ProposalSummary[]> {
    const services = await this.getContent(this.opts.basePath);
    if (!services) {
      this.opts.logger.warn(
        `[proposals-backend] basePath ${this.opts.basePath} not found`,
      );
      return [];
    }

    const out: ProposalSummary[] = [];

    for (const svcEntry of services) {
      if (svcEntry.type !== 'dir') continue;
      // Skip mentor / archive folders that don't follow the proposals convention.
      if (svcEntry.name.startsWith('_')) continue;

      const proposalsDir = `${this.opts.basePath}/${svcEntry.name}/proposals`;
      const slugs = await this.getContent(proposalsDir);
      if (!slugs) continue;

      for (const slugEntry of slugs) {
        if (slugEntry.type !== 'dir') continue;

        const statusPath = `${proposalsDir}/${slugEntry.name}/.status.yaml`;
        let status: StatusYaml = { status: 'proposed' };
        try {
          const file = await this.getFile(statusPath);
          if (file) status = parseStatusYaml(file.content);
        } catch (err) {
          this.opts.logger.warn(
            `[proposals-backend] Could not read ${statusPath}: ${err}`,
          );
        }

        out.push({
          service: svcEntry.name,
          slug: slugEntry.name,
          status: status.status,
          updated_at: status.updated_at,
          updated_by: status.updated_by,
          pr: status.pr,
          notes: status.notes,
        });
      }
    }

    return out;
  }

  /** Fetch a single proposal with all four markdown files + status. */
  async getProposal(
    service: string,
    slug: string,
  ): Promise<ProposalDetail | null> {
    const dir = `${this.opts.basePath}/${service}/proposals/${slug}`;
    const docs: ProposalDocuments = {};
    let foundAny = false;

    for (const filename of DOC_FILES) {
      const file = await this.getFile(`${dir}/${filename}`);
      if (!file) continue;
      foundAny = true;
      switch (filename) {
        case 'requirements.md':
          docs.requirements = file.content;
          break;
        case 'design.md':
          docs.design = file.content;
          break;
        case 'tasks.md':
          docs.tasks = file.content;
          break;
        case 'proposed-content.md':
          docs.proposedContent = file.content;
          break;
        default:
          break;
      }
    }

    if (!foundAny) return null;

    let status: StatusYaml = { status: 'proposed' };
    const statusFile = await this.getFile(`${dir}/.status.yaml`);
    if (statusFile) status = parseStatusYaml(statusFile.content);

    return {
      service,
      slug,
      status: status.status,
      updated_at: status.updated_at,
      updated_by: status.updated_by,
      pr: status.pr,
      notes: status.notes,
      documents: docs,
    };
  }

  /**
   * Lightweight status lookup for the accept/reject write path — unlike
   * `getProposal`, this does not fetch the (unused, in this context) doc
   * markdown files. Existence is confirmed via the proposals directory
   * listing rather than probing every doc file.
   */
  async getStatusForWrite(
    service: string,
    slug: string,
  ): Promise<
    (StatusYaml & { sha?: string; record?: Record<string, unknown> }) | null
  > {
    const dir = `${this.opts.basePath}/${service}/proposals/${slug}`;
    const entries = await this.getContent(dir);
    if (!entries) return null;

    const statusFile = await this.getFile(`${dir}/.status.yaml`);
    if (!statusFile) return { status: 'proposed' };
    return {
      ...parseStatusYaml(statusFile.content),
      sha: statusFile.sha,
      record: readStatusRecord(statusFile.content),
    };
  }

  /**
   * Write `.status.yaml` for a proposal. `knownSha` is the one the caller
   * read, and absent only if there was no file then. It is not looked up
   * again: a file that appeared or changed since must fail the write, not be
   * overwritten with a payload built without it.
   */
  async writeStatus(
    service: string,
    slug: string,
    payload: StatusYaml & Record<string, unknown>,
    commitMessage: string,
    knownSha?: string,
  ): Promise<void> {
    const path = `${this.opts.basePath}/${service}/proposals/${slug}/.status.yaml`;

    // Stable key order so diffs are readable; every other field follows.
    const { status, updated_at, updated_by, pr, notes, ...rest } = payload;
    const ordered = {
      status,
      updated_at,
      updated_by,
      ...(pr !== undefined ? { pr } : {}),
      ...(notes !== undefined ? { notes } : {}),
      ...rest,
    };
    const yaml = yamlDump(ordered, { lineWidth: 100, noRefs: true });

    const headers = await this.authHeaders();
    const url = `${this.apiBase}/repos/${this.opts.org}/${this.opts.repo}/contents/${path}`;
    const body: Record<string, unknown> = {
      message: commitMessage,
      content: Buffer.from(yaml, 'utf-8').toString('base64'),
      branch: this.opts.branch,
    };
    if (knownSha) body.sha = knownSha;

    const res = await fetch(url, {
      method: 'PUT',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (res.status === 409 || res.status === 422) {
      throw new GitopsConflictError(
        `${service}/${slug} was modified concurrently; reload and retry`,
      );
    }
    if (!res.ok) {
      throw new Error(
        `GitHub API ${res.status} on PUT ${path}: ${await res.text()}`,
      );
    }
    this.opts.logger.info(
      `[proposals-backend] wrote ${path} status=${payload.status} by=${payload.updated_by}`,
    );
  }
}

export function buildGitopsClient(
  config: Config,
  logger: LoggerService,
): GitopsClient {
  const repoFull = config.getString('mctl.proposals.gitopsRepo');
  const [org, repo] = repoFull.split('/');
  if (!org || !repo) {
    throw new Error(
      `mctl.proposals.gitopsRepo must be 'owner/repo', got '${repoFull}'`,
    );
  }
  const branch = config.getOptionalString('mctl.proposals.branch') ?? 'main';
  const basePath =
    config.getOptionalString('mctl.proposals.basePath') ??
    'platform-gitops/agents-state';

  const integrations = ScmIntegrations.fromConfig(config);
  const credentialsProvider =
    DefaultGithubCredentialsProvider.fromIntegrations(integrations);

  return new GitopsClient({
    org,
    repo,
    branch,
    basePath,
    integrations,
    credentialsProvider,
    logger,
  });
}
