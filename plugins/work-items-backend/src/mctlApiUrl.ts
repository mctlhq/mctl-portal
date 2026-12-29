import type { Request, Response, NextFunction } from 'express';

const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

export type MctlApiUrl =
  | { baseUrl: string; error?: undefined }
  | { baseUrl?: undefined; error: string };

/**
 * Reads an mctl-api base URL. There is deliberately no default: a lost or
 * renamed key must not send the call through the public ingress (mctl-gitops
 * ADR 0005). Plaintext http is accepted only for in-cluster Services and, for
 * local development, loopback.
 */
export function readMctlApiUrl(
  config: { getOptionalString(key: string): string | undefined },
  key: string,
): MctlApiUrl {
  let url: URL;
  try {
    // getOptionalString throws for an empty string.
    const raw = config.getOptionalString(key);
    if (!raw) return { error: `${key} is required and unset` };
    url = new URL(raw);
  } catch {
    return { error: `${key} is empty or not a URL` };
  }
  const inCluster = url.hostname.endsWith('.svc.cluster.local');
  if (
    url.protocol !== 'https:' &&
    !(
      url.protocol === 'http:' &&
      (inCluster || LOOPBACK_HOSTS.includes(url.hostname))
    )
  ) {
    return {
      error: `${key} must use https; http is allowed only for *.svc.cluster.local and loopback`,
    };
  }
  return { baseUrl: url.toString().replace(/\/$/, '') };
}

/** Disables one plugin without stopping the backend (and sign-in with it). */
export function unavailableHandler(code: string, message: string) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (req.path === '/health') {
      res.json({ status: 'unconfigured' });
      return;
    }
    if (!res.headersSent) {
      res.status(503).json({ error: message, code });
      return;
    }
    next();
  };
}
