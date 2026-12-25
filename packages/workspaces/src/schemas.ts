import { z } from 'zod';

/** Input contracts shared by the API routes and the service layer. */

const collapseWhitespace = (value: string) => value.replace(/\s+/g, ' ').trim();

export const workspaceNameSchema = z
  .string({ error: 'Enter a workspace name' })
  .transform(collapseWhitespace)
  .pipe(
    z
      .string()
      .min(1, 'Enter a workspace name')
      .max(80, 'Use at most 80 characters')
      // eslint-disable-next-line no-control-regex
      .refine((v) => !/[\u0000-\u001f\u007f]/.test(v), 'Remove control characters'),
  );

export const emailSchema = z
  .string({ error: 'Enter an email address' })
  .trim()
  .toLowerCase()
  .max(320, 'Email address is too long')
  .pipe(z.email('Enter a valid email address'));

export const invitableRoleSchema = z.enum(['admin', 'member'], {
  error: 'Role must be admin or member',
});

export const createWorkspaceInput = z.object({ name: workspaceNameSchema }).strict();
export type CreateWorkspaceInput = z.infer<typeof createWorkspaceInput>;

export const createInvitationInput = z
  .object({ email: emailSchema, role: invitableRoleSchema.default('member') })
  .strict();
export type CreateInvitationInput = z.infer<typeof createInvitationInput>;

export const acceptInvitationInput = z.union([
  z.object({ token: z.string().min(1).max(128) }).strict(),
  z.object({ invitationId: z.uuid() }).strict(),
]);
export type AcceptInvitationInput = z.infer<typeof acceptInvitationInput>;

/** M2: skip. M4: `uploaded` once a CV version has been uploaded and verified. */
export const cvStepInput = z.object({ action: z.enum(['skip', 'uploaded']) }).strict();
export type CvStepInput = z.infer<typeof cvStepInput>;

export const uuidParam = z.uuid({ error: 'Invalid id' });

// ---- M3: workspace management ------------------------------------------------

export const workspaceRoleSchema = z.enum(['owner', 'admin', 'member'], {
  error: 'Role must be owner, admin or member',
});

export const switchWorkspaceInput = z.object({ workspaceId: z.uuid('Invalid workspace') }).strict();
export type SwitchWorkspaceInput = z.infer<typeof switchWorkspaceInput>;

export const renameWorkspaceInput = z.object({ name: workspaceNameSchema }).strict();
export type RenameWorkspaceInput = z.infer<typeof renameWorkspaceInput>;

export const deleteWorkspaceInput = z
  .object({ confirmName: z.string({ error: 'Type the workspace name' }).max(200) })
  .strict();
export type DeleteWorkspaceInput = z.infer<typeof deleteWorkspaceInput>;

export const changeMemberRoleInput = z.object({ role: workspaceRoleSchema }).strict();
export type ChangeMemberRoleInput = z.infer<typeof changeMemberRoleInput>;

export const transferOwnershipInput = z.object({ userId: z.uuid('Choose a member') }).strict();
export type TransferOwnershipInput = z.infer<typeof transferOwnershipInput>;

/** Body of action endpoints that take no input (`{}`); unknown fields are rejected. */
export const emptyInput = z.object({}).strict();

export type WorkspaceRole = 'owner' | 'admin' | 'member';
