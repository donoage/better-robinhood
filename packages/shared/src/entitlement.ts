import { z } from 'zod';

export const EntitlementModeSchema = z.enum([
  'disabled',
  'unauthenticated',
  'active',
  'exit_only',
]);
export type EntitlementMode = z.infer<typeof EntitlementModeSchema>;

export const EntitlementClaimsSchema = z.object({
  iss: z.string().min(1),
  aud: z.string().min(1),
  sub: z.string().min(1),
  iat: z.number().int().nonnegative(),
  exp: z.number().int().positive(),
  discordUserId: z.string().regex(/^\d{17,20}$/),
  discordUsername: z.string().min(1).max(128),
  entitlementActive: z.boolean(),
  roles: z.array(z.string()).default([]),
});
export type EntitlementClaims = z.infer<typeof EntitlementClaimsSchema>;

export const EntitlementStatusSchema = z.object({
  required: z.boolean(),
  mode: EntitlementModeSchema,
  authenticated: z.boolean(),
  entitlementActive: z.boolean(),
  controlPlaneUrl: z.string().nullable(),
  discordUserId: z.string().nullable(),
  discordUsername: z.string().nullable(),
  roles: z.array(z.string()),
  expiresAtMs: z.number().int().nullable(),
  lastVerifiedAtMs: z.number().int().nullable(),
  reason: z.string().nullable(),
});
export type EntitlementStatus = z.infer<typeof EntitlementStatusSchema>;

export const DesktopReleasePlatformSchema = z.enum(['mac-arm64', 'mac-x64', 'win-x64']);
export type DesktopReleasePlatform = z.infer<typeof DesktopReleasePlatformSchema>;

export const DesktopReleaseAssetSchema = z.object({
  version: z.string().min(1),
  platform: DesktopReleasePlatformSchema,
  filename: z.string().min(1),
  sha512: z.string().min(1),
  sizeBytes: z.number().int().nonnegative(),
  publishedAtIso: z.string().min(1),
});
export type DesktopReleaseAsset = z.infer<typeof DesktopReleaseAssetSchema>;
