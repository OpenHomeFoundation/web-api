import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

/** Buffer's GraphQL endpoint. Every query is a POST to the root. */
export const BUFFER_API_URL = 'https://api.buffer.com';

/** The environment variable holding the personal API key. */
export const BUFFER_API_TOKEN_ENV = 'BUFFER_API_TOKEN';

/**
 * Buffer caps a query at 30 aliases. Both batched queries below spend one
 * alias per organization or channel, so larger sets go in several requests.
 */
export const MAX_ALIASES_PER_QUERY = 30;

/** A connected social profile, as this client's consumers read it. */
export interface BufferChannel {
  id: string;
  organizationId: string;
  /**
   * The social network, as Buffer's `Service` enum names it: `instagram`,
   * `facebook`, `twitter`, `linkedin`, `youtube`, `mastodon`, `bluesky`, …
   */
  service: string;
  /** The handle or username on the network. */
  name: string;
  displayName?: string;
  avatar?: string;
  /** The profile's page on the network, when Buffer knows it. */
  externalLink?: string;
}

/** One file attached to a post. */
export interface BufferAsset {
  type?: string;
  status?: string;
  source?: string;
  thumbnail?: string;
}

/** One normalized metric on a sent post, e.g. `{ type: 'reactions', value: 12 }`. */
export interface BufferMetric {
  type: string;
  value: number;
}

/** A sent post, as this client's consumers read it. */
export interface BufferPost {
  id: string;
  channelId: string;
  text: string;
  /** Present on the networks whose posts carry one: YouTube, Pinterest, … */
  title?: string;
  /** The post's URL on the network. */
  externalLink?: string;
  sentAt?: string;
  dueAt?: string;
  assets: BufferAsset[];
  /**
   * Only the metrics the network has reported so far. Buffer pulls metrics
   * once a day, so a fresh post has none, and an absent metric is unknown
   * rather than zero.
   */
  metrics: BufferMetric[];
}

/** The configured channel a latest-post lookup is for. */
export interface ChannelRef {
  id: string;
  organizationId: string;
}

const CHANNEL_FIELDS = `
  id
  organizationId
  service
  name
  displayName
  avatar
  externalLink
`;

/**
 * Only the networks whose post metadata carries a title are asked for one;
 * every other network's post is just text.
 */
const POST_FIELDS = `
  id
  channelId
  text
  externalLink
  sentAt
  dueAt
  assets {
    type
    status
    source
    thumbnail
  }
  metrics {
    type
    value
  }
  metadata {
    ... on YoutubePostMetadata { title }
    ... on PinterestPostMetadata { title }
    ... on FacebookPostMetadata { title }
    ... on GoogleBusinessPostMetadata { title }
  }
`;

interface GraphQLResponse<T> {
  data?: T | null;
  errors?: { message?: string }[];
}

interface RawChannel {
  id?: string;
  organizationId?: string;
  service?: string;
  name?: string;
  displayName?: string | null;
  avatar?: string | null;
  externalLink?: string | null;
}

interface RawPost {
  id?: string;
  channelId?: string;
  text?: string | null;
  externalLink?: string | null;
  sentAt?: string | null;
  dueAt?: string | null;
  assets?: (BufferAsset | null)[] | null;
  metrics?: ({ type?: string; value?: number } | null)[] | null;
  metadata?: { title?: string | null } | null;
}

interface RawPostsResults {
  edges?: ({ node?: RawPost | null } | null)[] | null;
}

const chunk = <T>(items: readonly T[], size: number): T[][] => {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
};

/** Empty strings and nulls from the API are absent values to us. */
const optional = (value: string | null | undefined): string | undefined =>
  value ? value : undefined;

/**
 * The low-level Buffer API surface. Consumers get validated, pared-down
 * objects or a thrown error — never a half-trusted response — so every
 * feature reading from Buffer shares one place where the key handling and
 * transport can change.
 */
@Injectable()
export class BufferClient {
  constructor(private readonly config: ConfigService) {}

  /** The IDs of every organization the API key can see. */
  async organizationIds(): Promise<string[]> {
    const data = await this.query<{
      account?: { organizations?: ({ id?: string } | null)[] | null } | null;
    }>('query OrganizationIds { account { organizations { id } } }');
    return (data.account?.organizations ?? [])
      .map((org) => org?.id)
      .filter((id): id is string => typeof id === 'string' && id !== '');
  }

  /**
   * Every channel in the given organizations, fetched one alias per
   * organization. Channels are listed per organization rather than looked up
   * by ID because Buffer fails the whole query when one `channel(id)` lookup
   * misses — one stale ID in configuration would blank every brand.
   */
  async channels(organizationIds: readonly string[]): Promise<BufferChannel[]> {
    const channels: BufferChannel[] = [];
    for (const ids of chunk(organizationIds, MAX_ALIASES_PER_QUERY)) {
      const declarations = ids.map((_, i) => `$o${i}: OrganizationId!`);
      const fields = ids.map(
        (_, i) =>
          `o${i}: channels(input: { organizationId: $o${i} }) { ${CHANNEL_FIELDS} }`,
      );
      const data = await this.query<Record<string, RawChannel[] | null>>(
        `query Channels(${declarations.join(', ')}) { ${fields.join('\n')} }`,
        Object.fromEntries(ids.map((id, i) => [`o${i}`, id])),
      );
      ids.forEach((_, i) => {
        for (const raw of data[`o${i}`] ?? []) {
          const channel = this.toChannel(raw);
          if (channel) {
            channels.push(channel);
          }
        }
      });
    }
    return channels;
  }

  /**
   * The most recently sent post on each channel, keyed by channel ID. A
   * channel with nothing sent yet is absent from the map. One alias per
   * channel, so a handful of brands cost one request.
   */
  async latestSentPosts(
    channels: readonly ChannelRef[],
  ): Promise<Map<string, BufferPost>> {
    const latest = new Map<string, BufferPost>();
    for (const batch of chunk(channels, MAX_ALIASES_PER_QUERY)) {
      const declarations = batch.flatMap((_, i) => [
        `$o${i}: OrganizationId!`,
        `$c${i}: ChannelId!`,
      ]);
      const fields = batch.map(
        (_, i) =>
          `p${i}: posts(first: 1, input: {` +
          ` organizationId: $o${i},` +
          ` filter: { status: [sent], channelIds: [$c${i}] },` +
          ` sort: [{ field: dueAt, direction: desc }, { field: createdAt, direction: desc }]` +
          ` }) { edges { node { ${POST_FIELDS} } } }`,
      );
      const variables: Record<string, string> = {};
      batch.forEach((channel, i) => {
        variables[`o${i}`] = channel.organizationId;
        variables[`c${i}`] = channel.id;
      });
      const data = await this.query<Record<string, RawPostsResults | null>>(
        `query LatestSentPosts(${declarations.join(', ')}) { ${fields.join('\n')} }`,
        variables,
      );
      batch.forEach((channel, i) => {
        const post = this.toPost(data[`p${i}`]?.edges?.[0]?.node);
        // The filter already scopes to the channel; checking again means a
        // misbehaving response cannot file one brand's post under another.
        if (post && post.channelId === channel.id) {
          latest.set(channel.id, post);
        }
      });
    }
    return latest;
  }

  private async query<T>(
    query: string,
    variables: Record<string, string> = {},
  ): Promise<T> {
    const token = this.config.get<string>(BUFFER_API_TOKEN_ENV);
    if (!token) {
      throw new Error(`${BUFFER_API_TOKEN_ENV} is not set`);
    }
    const res = await fetch(BUFFER_API_URL, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(
        `Buffer API request failed: ${res.status} ${res.statusText}` +
          (body ? ` - ${body.slice(0, 500)}` : ''),
      );
    }
    // Asserted rather than validated: the response is untrusted JSON, and the
    // to* mappers below check every field they read.
    const body = (await res.json()) as GraphQLResponse<T>;
    // GraphQL reports failures with a 200 and an errors array. Any error is
    // treated as a failed request, so a partial answer never replaces state.
    if (body.errors?.length || !body.data) {
      const messages = (body.errors ?? [])
        .map((error) => error.message)
        .filter(Boolean)
        .join('; ');
      throw new Error(
        `Buffer API returned errors: ${messages || 'no data in response'}`,
      );
    }
    return body.data;
  }

  private toChannel(raw: RawChannel | null | undefined): BufferChannel | null {
    if (
      !raw?.id ||
      !raw.organizationId ||
      !raw.service ||
      typeof raw.name !== 'string'
    ) {
      return null;
    }
    return {
      id: raw.id,
      organizationId: raw.organizationId,
      service: raw.service,
      name: raw.name,
      displayName: optional(raw.displayName),
      avatar: optional(raw.avatar),
      externalLink: optional(raw.externalLink),
    };
  }

  private toPost(raw: RawPost | null | undefined): BufferPost | null {
    if (!raw?.id || !raw.channelId) {
      return null;
    }
    return {
      id: raw.id,
      channelId: raw.channelId,
      text: raw.text ?? '',
      title: optional(raw.metadata?.title),
      externalLink: optional(raw.externalLink),
      sentAt: optional(raw.sentAt),
      dueAt: optional(raw.dueAt),
      assets: (raw.assets ?? []).filter(
        (asset): asset is BufferAsset => asset !== null,
      ),
      metrics: (raw.metrics ?? []).flatMap((metric) =>
        metric &&
        typeof metric.type === 'string' &&
        typeof metric.value === 'number' &&
        Number.isFinite(metric.value)
          ? [{ type: metric.type, value: metric.value }]
          : [],
      ),
    };
  }
}
