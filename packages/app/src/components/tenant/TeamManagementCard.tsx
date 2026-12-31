import { useState, useEffect, useCallback } from 'react';
import {
  Box,
  Card,
  CardContent,
  CardHeader,
  Chip,
  CircularProgress,
  Divider,
  IconButton,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  Tooltip,
  Typography,
} from '@material-ui/core';
import DeleteIcon from '@material-ui/icons/Delete';
import RefreshIcon from '@material-ui/icons/Refresh';
import { makeStyles } from '@material-ui/core/styles';
import { useEntity } from '@backstage/plugin-catalog-react';
import {
  discoveryApiRef,
  fetchApiRef,
  useApi,
  identityApiRef,
} from '@backstage/core-plugin-api';
import { useIsAdmin } from '../../hooks/useIsAdmin';
import { usePlatformConfig } from '../../platformConfig';

// ─── Types ────────────────────────────────────────────────────────────────────

type Role = 'owner' | 'developer' | 'viewer';

interface TenantMember {
  tenantName: string;
  userId: string;
  role: Role;
  invitedAt: string;
  invitedBy: string;
}

/**
 * Where membership is decided. The portal only mirrors it: `tenant.members`
 * in this file is synced into the portal, and every change to it is a
 * reviewed pull request (mctl-portal#193).
 */
export const membersSourceFile = (tenantName: string): string =>
  `platform-gitops/tenants/${tenantName}/values.yaml`;

export const isTenantResource = (entity: any): boolean =>
  entity?.kind === 'Resource' &&
  Boolean(entity?.metadata?.annotations?.['mctl.me/tenant-name']);

// ─── Styles ───────────────────────────────────────────────────────────────────

const useStyles = makeStyles(theme => ({
  tableHead: {
    backgroundColor: theme.palette.background.default,
  },
  roleChip: {
    fontSize: '0.7rem',
    height: 20,
  },
  ownerChip: {
    backgroundColor: theme.palette.primary.main,
    color: theme.palette.primary.contrastText,
  },
  developerChip: {
    backgroundColor: theme.palette.success?.main ?? '#4caf50',
    color: '#fff',
  },
  viewerChip: {
    backgroundColor: theme.palette.grey[500],
    color: '#fff',
  },
  managedNote: {
    marginTop: theme.spacing(2),
    color: theme.palette.text.secondary,
  },
  emptyState: {
    padding: theme.spacing(4),
    textAlign: 'center',
    color: theme.palette.text.secondary,
  },
  argoLink: {
    fontSize: '0.85rem',
    color: theme.palette.primary.main,
    textDecoration: 'none',
    '&:hover': { textDecoration: 'underline' },
  },
}));

// ─── Role chip helper ─────────────────────────────────────────────────────────

const RoleChip = ({ role }: { role: Role }) => {
  const classes = useStyles();
  const chipClasses: Record<Role, string> = {
    owner: classes.ownerChip,
    developer: classes.developerChip,
    viewer: classes.viewerChip,
  };
  const chipClass = chipClasses[role] ?? classes.viewerChip;
  return (
    <Chip
      label={role}
      size="small"
      className={`${classes.roleChip} ${chipClass}`}
    />
  );
};

// ─── Main component ───────────────────────────────────────────────────────────

export const TeamManagementCard = () => {
  const classes = useStyles();
  const { entity } = useEntity();
  const discoveryApi = useApi(discoveryApiRef);
  const { fetch } = useApi(fetchApiRef);
  const identityApi = useApi(identityApiRef);
  const { argocdBaseUrl } = usePlatformConfig();
  // Only decides whether the remove button is drawn; the backend decides who
  // may remove (mctl-portal#193).
  const isAdmin = useIsAdmin();

  const tenantName = entity?.metadata?.annotations?.['mctl.me/tenant-name'] ?? entity?.metadata?.name ?? '';

  const [members, setMembers] = useState<TenantMember[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [removeNotice, setRemoveNotice] = useState<string | null>(null);
  const [currentUserId, setCurrentUserId] = useState<string | undefined>();
  const [currentRole, setCurrentRole] = useState<Role | null>(null);

  // Load current user identity
  useEffect(() => {
    identityApi.getBackstageIdentity().then(identity => {
      const username = identity.userEntityRef.split('/').pop();
      setCurrentUserId(username);
    }).catch(() => {});
  }, [identityApi]);

  const loadMembers = useCallback(async () => {
    if (!tenantName) return;
    setLoading(true);
    setError(null);
    try {
      const baseUrl = await discoveryApi.getBaseUrl('tenant-management');
      const resp = await fetch(`${baseUrl}/tenants/${tenantName}/members`);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      setMembers(data.members ?? []);
    } catch (err: any) {
      setError(err.message ?? 'Failed to load team members');
    } finally {
      setLoading(false);
    }
  }, [tenantName, discoveryApi, fetch]);

  // Determine current user's role after members load
  useEffect(() => {
    if (currentUserId && members.length > 0) {
      const me = members.find(m => m.userId === currentUserId);
      setCurrentRole(me?.role ?? null);
    }
  }, [currentUserId, members]);

  useEffect(() => {
    loadMembers();
  }, [loadMembers]);

  const handleRemove = async (userId: string) => {
    if (
      // eslint-disable-next-line no-alert -- a plain confirmation is enough here
      !window.confirm(
        `Remove ${userId} from tenant ${tenantName} in the portal? If the ` +
          'entry is still in mctl-gitops, the next sync adds the member back.',
      )
    ) {
      return;
    }
    setRemoving(true);
    setRemoveError(null);
    setRemoveNotice(null);
    try {
      const baseUrl = await discoveryApi.getBaseUrl('tenant-management');
      const resp = await fetch(
        `${baseUrl}/tenants/${encodeURIComponent(
          tenantName,
        )}/members/${encodeURIComponent(userId)}`,
        { method: 'DELETE' },
      );
      const body = await resp.json().catch(() => null);
      // Only an answer that names the removed member is a removal.
      if (!resp.ok || !body?.removed) {
        throw new Error(
          body?.error ?? `The removal was not confirmed (HTTP ${resp.status})`,
        );
      }
      setRemoveNotice(`${userId}: ${body.message ?? 'removed'}`);
      // The row is gone even if the reload below fails.
      setMembers(prev => prev.filter(m => m.userId !== userId));
      await loadMembers();
    } catch (err: any) {
      setRemoveError(err.message ?? 'Failed to remove member');
    } finally {
      setRemoving(false);
    }
  };

  if (!tenantName) {
    return (
      <Card>
        <CardContent>
          <Typography variant="body2" color="textSecondary">
            No tenant annotation found on this entity.
          </Typography>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader
        title="Team Members"
        subheader={
          <Box display="flex" alignItems="center" justifyContent="space-between">
            <Typography variant="body2" color="textSecondary">
              Tenant: <strong>{tenantName}</strong>
              {currentRole && (
                <>
                  {' · '}Your role: <RoleChip role={currentRole} />
                </>
              )}
            </Typography>
            <Box display="flex" alignItems="center" style={{ gap: '8px' }}>
              <a
                href={`${argocdBaseUrl}/${tenantName}`}
                target="_blank"
                rel="noopener noreferrer"
                className={classes.argoLink}
              >
                View in ArgoCD ↗
              </a>
              <Tooltip title="Refresh">
                <IconButton size="small" onClick={loadMembers} disabled={loading}>
                  <RefreshIcon fontSize="small" />
                </IconButton>
              </Tooltip>
            </Box>
          </Box>
        }
      />
      <Divider />
      <CardContent>
        {loading && (
          <Box display="flex" justifyContent="center" py={3}>
            <CircularProgress size={32} />
          </Box>
        )}

        {error && (
          <Typography color="error" variant="body2" gutterBottom>
            {error}
          </Typography>
        )}

        {removeError && (
          <Typography
            color="error"
            variant="body2"
            gutterBottom
            data-testid="member-remove-error"
          >
            {removeError}
          </Typography>
        )}

        {removeNotice && (
          <Typography
            variant="body2"
            gutterBottom
            data-testid="member-remove-notice"
          >
            {removeNotice}
          </Typography>
        )}

        {!loading && !error && members.length === 0 && (
          <Typography variant="body2" className={classes.emptyState}>
            No team members yet.
          </Typography>
        )}

        {!loading && members.length > 0 && (
          <Table size="small">
            <TableHead className={classes.tableHead}>
              <TableRow>
                <TableCell>GitHub Username</TableCell>
                <TableCell>Role</TableCell>
                <TableCell>Added By</TableCell>
                <TableCell>Since</TableCell>
                {isAdmin && <TableCell align="right">Actions</TableCell>}
              </TableRow>
            </TableHead>
            <TableBody>
              {members.map(member => (
                <TableRow key={member.userId}>
                  <TableCell>
                    <Box display="flex" alignItems="center" style={{ gap: '8px' }}>
                      <img
                        src={`https://github.com/${member.userId}.png?size=24`}
                        alt={member.userId}
                        width={24}
                        height={24}
                        style={{ borderRadius: '50%' }}
                        onError={e => { (e.target as HTMLImageElement).style.display = 'none'; }}
                      />
                      <a
                        href={`https://github.com/${member.userId}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className={classes.argoLink}
                      >
                        {member.userId}
                      </a>
                      {member.userId === currentUserId && (
                        <Chip label="you" size="small" className={classes.roleChip} />
                      )}
                    </Box>
                  </TableCell>
                  <TableCell>
                    <RoleChip role={member.role} />
                  </TableCell>
                  <TableCell>
                    <Typography variant="body2" color="textSecondary">
                      {member.invitedBy}
                    </Typography>
                  </TableCell>
                  <TableCell>
                    <Typography variant="body2" color="textSecondary">
                      {new Date(member.invitedAt).toLocaleDateString()}
                    </Typography>
                  </TableCell>
                  {isAdmin && (
                    <TableCell align="right">
                      {member.userId !== currentUserId && (
                        <Tooltip title="Remove from the portal">
                          <span>
                            <IconButton
                              size="small"
                              aria-label={`Remove ${member.userId}`}
                              disabled={removing}
                              onClick={() => handleRemove(member.userId)}
                            >
                              <DeleteIcon fontSize="small" />
                            </IconButton>
                          </span>
                        </Tooltip>
                      )}
                    </TableCell>
                  )}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}

        {/* Membership is decided in mctl-gitops, not here. */}
        <Divider style={{ marginTop: 16, marginBottom: 8 }} />
        <Typography
          variant="body2"
          className={classes.managedNote}
          data-testid="members-managed-in-gitops"
        >
          Members cannot be added or changed here. They are managed in the{' '}
          <code>mctl-gitops</code> repository: to add a member or to change a
          role, open a pull request that edits <code>tenant.members</code> in{' '}
          <code>{membersSourceFile(tenantName)}</code>. The change shows up
          here after it is merged and synced.
        </Typography>
        {/*
          The sync only adds members and updates roles. Until it also removes
          rows, say so: a reader who deletes an entry must not conclude that
          portal access is gone (mctl-portal#193).
        */}
        <Typography
          variant="body2"
          className={classes.managedNote}
          data-testid="members-removal-not-synced"
        >
          Removing a member takes two steps, because deleting the entry from
          that file does not remove the member from the portal: their portal
          access stays. After the pull request is merged, a platform admin also
          removes the member here, with the remove button that only platform
          admins see. While the entry is still in the file, the next sync adds
          the member back.
        </Typography>
      </CardContent>
    </Card>
  );
};

