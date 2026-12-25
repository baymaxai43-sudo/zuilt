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

export const cvStepInput = z.object({ action: z.literal('skip') }).strict();
export type CvStepInput = z.infer<typeof cvStepInput>;

export const uuidParam = z.uuid({ error: 'Invalid id' });

export type WorkspaceRole = 'owner' | 'admin' | 'member';
