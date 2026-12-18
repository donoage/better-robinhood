import { z } from 'zod';

const SNOWFLAKE_RE = /^\d{17,20}$/;

const DiscordTokenResponseSchema = z.object({
  access_token: z.string().min(1),
  token_type: z.string().optional(),
});

const DiscordUserSchema = z.object({
  id: z.string().regex(SNOWFLAKE_RE),
  username: z.string().min(1),
  global_name: z.string().nullable().optional(),
  avatar: z.string().nullable().optional(),
});

const DiscordGuildMemberSchema = z.object({
  roles: z.array(z.string().regex(SNOWFLAKE_RE)),
});

export interface DiscordUserProfile {
  discordUserId: string;
  discordUsername: string;
  discordAvatar: string | null;
}

export type GuildRoleLookupResult =
  | { status: 'member'; roles: string[] }
  | { status: 'not_in_guild'; roles: [] }
  | { status: 'transient_error'; reason: string };

export interface DiscordClient {
  buildAuthorizeUrl(params: { state: string; redirectUri: string }): string;
  exchangeCodeForUser(code: string, redirectUri: string): Promise<DiscordUserProfile>;
  getGuildMemberRoles(discordUserId: string): Promise<GuildRoleLookupResult>;
}

export interface DiscordClientOptions {
  clientId: string;
  clientSecret: string;
  botToken: string;
  guildId: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

export class HttpDiscordClient implements DiscordClient {
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly botToken: string;
  private readonly guildId: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;

  constructor(opts: DiscordClientOptions) {
    if (!SNOWFLAKE_RE.test(opts.clientId)) {
      throw new Error('DISCORD_CLIENT_ID must be a valid Discord snowflake');
    }
    if (!SNOWFLAKE_RE.test(opts.guildId)) {
      throw new Error('DISCORD_GUILD_ID must be a valid Discord snowflake');
    }
    if (!opts.clientSecret.trim()) {
      throw new Error('DISCORD_CLIENT_SECRET is required');
    }
    if (!opts.botToken.trim()) {
      throw new Error('DISCORD_BOT_TOKEN is required');
    }
    this.clientId = opts.clientId;
    this.clientSecret = opts.clientSecret;
    this.botToken = opts.botToken;
    this.guildId = opts.guildId;
    this.fetchFn = opts.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.timeoutMs = opts.timeoutMs ?? 10_000;
  }

  buildAuthorizeUrl(params: { state: string; redirectUri: string }): string {
    const url = new URL('https://discord.com/oauth2/authorize');
    url.searchParams.set('client_id', this.clientId);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('redirect_uri', params.redirectUri);
    url.searchParams.set('scope', 'identify');
    url.searchParams.set('state', params.state);
    return url.toString();
  }

  async exchangeCodeForUser(code: string, redirectUri: string): Promise<DiscordUserProfile> {
    const form = new URLSearchParams();
    form.set('client_id', this.clientId);
    form.set('client_secret', this.clientSecret);
    form.set('grant_type', 'authorization_code');
    form.set('code', code);
    form.set('redirect_uri', redirectUri);

    const tokenRes = await this.fetchFn('https://discord.com/api/v10/oauth2/token', {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: form.toString(),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!tokenRes.ok) {
      throw new Error(`Discord token exchange failed (HTTP ${tokenRes.status})`);
    }
    const tokenJson: unknown = await tokenRes.json();
    const tokenParsed = DiscordTokenResponseSchema.safeParse(tokenJson);
    if (!tokenParsed.success) {
      throw new Error('Discord token endpoint returned malformed payload');
    }

    const meRes = await this.fetchFn('https://discord.com/api/v10/users/@me', {
      method: 'GET',
      headers: {
        authorization: `Bearer ${tokenParsed.data.access_token}`,
        accept: 'application/json',
      },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!meRes.ok) {
      throw new Error(`Discord user profile fetch failed (HTTP ${meRes.status})`);
    }
    const meJson: unknown = await meRes.json();
    const userParsed = DiscordUserSchema.safeParse(meJson);
    if (!userParsed.success) {
      throw new Error('Discord user endpoint returned malformed payload');
    }

    return {
      discordUserId: userParsed.data.id,
      discordUsername: userParsed.data.global_name?.trim() || userParsed.data.username,
      discordAvatar: userParsed.data.avatar ?? null,
    };
  }

  async getGuildMemberRoles(discordUserId: string): Promise<GuildRoleLookupResult> {
    if (!SNOWFLAKE_RE.test(discordUserId)) {
      return { status: 'not_in_guild', roles: [] };
    }
    try {
      const res = await this.fetchFn(
        `https://discord.com/api/v10/guilds/${this.guildId}/members/${discordUserId}`,
        {
          method: 'GET',
          headers: {
            authorization: `Bot ${this.botToken}`,
            accept: 'application/json',
          },
          signal: AbortSignal.timeout(this.timeoutMs),
        },
      );
      if (res.status === 404) {
        return { status: 'not_in_guild', roles: [] };
      }
      if (!res.ok) {
        return { status: 'transient_error', reason: `discord_http_${res.status}` };
      }
      const json: unknown = await res.json();
      const parsed = DiscordGuildMemberSchema.safeParse(json);
      if (!parsed.success) {
        return { status: 'transient_error', reason: 'discord_malformed_member' };
      }
      return { status: 'member', roles: parsed.data.roles };
    } catch {
      return { status: 'transient_error', reason: 'discord_network_error' };
    }
  }
}

export function evaluateDiscordEntitlement(params: {
  discordUserId: string;
  roles: readonly string[];
  allowedRoleIds: ReadonlySet<string>;
  adminDiscordUserIds: ReadonlySet<string>;
}): { active: boolean; matchedRoles: string[] } {
  const matched = params.roles.filter((r) => params.allowedRoleIds.has(r));
  if (params.adminDiscordUserIds.has(params.discordUserId)) {
    return { active: true, matchedRoles: matched.length > 0 ? matched : ['admin'] };
  }
  return { active: matched.length > 0, matchedRoles: matched };
}
