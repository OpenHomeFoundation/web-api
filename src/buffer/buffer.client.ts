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

/**
 * How many recent sent posts per channel are compared to find the latest.
 * Buffer can only sort by scheduled time (`dueAt`) or creation time, not by
 * when a post actually went out, and a post can be sent later than one
 * scheduled after it (a retried failure, a paused queue). So the most recently
 * scheduled few are fetched and the one sent last wins. Ten covers any
 * realistic reordering while keeping all 30 aliases in one request.
 */
export const LATEST_POST_CANDIDATES = 10;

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

/** A response object whose fields have not been checked yet. */
type Raw = Record<string, unknown>;

const isObject = (value: unknown): value is Raw =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A non-empty string, or undefined for anything else. */
const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined;

/** Epoch milliseconds of an ISO timestamp, or -Infinity when unusable. */
const time = (value: string | undefined): number => {
  const ms = value ? Date.parse(value) : NaN;
  return Number.isNaN(ms) ? -Infinity : ms;
};

/**
 * Thrown when a response parses but is not the shape the query asked for.
 * Failing the whole request keeps a malformed answer from replacing the
 * consumers' last good state with nothing.
 */
const unexpected = (what: string): Error =>
  new Error(`Buffer API returned an unexpected ${what} response`);

const chunk = <T>(items: readonly T[], size: number): T[][] => {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
};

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
    const data = await this.query(
      'query OrganizationIds { account { organizations { id } } }',
    );
    const organizations = isObject(data.account)
      ? data.account.organizations
      : undefined;
    if (!Array.isArray(organizations)) {
      throw unexpected('organizations');
    }
    return organizations
      .map((org) => (isObject(org) ? text(org.id) : undefined))
      .filter((id): id is string => id !== undefined);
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
      const data = await this.query(
        `query Channels(${declarations.join(', ')}) { ${fields.join('\n')} }`,
        Object.fromEntries(ids.map((id, i) => [`o${i}`, id])),
      );
      // Check every alias before using any, so a malformed answer fails the
      // request as a whole.
      const lists = ids.map((_, i) => data[`o${i}`]);
      if (!lists.every(Array.isArray)) {
        throw unexpected('channels');
      }
      for (const list of lists as unknown[][]) {
        for (const raw of list) {
          const channel = this.toChannel(raw);
          if (channel) {
            channels.push(channel);
          }
        }
      }
    }
    return channels;
  }

  /**
   * The most recently sent post on each channel, keyed by channel ID: the
   * latest `sentAt` among the channel's most recently scheduled sent posts
   * (see LATEST_POST_CANDIDATES). A channel with nothing sent yet is absent
   * from the map. One alias per channel, so a handful of brands cost one
   * request.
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
          `p${i}: posts(first: ${LATEST_POST_CANDIDATES}, input: {` +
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
      const data = await this.query(
        `query LatestSentPosts(${declarations.join(', ')}) { ${fields.join('\n')} }`,
        variables,
      );
      const edgeLists = batch.map((_, i) => {
        const results = data[`p${i}`];
        return isObject(results) ? results.edges : undefined;
      });
      if (!edgeLists.every(Array.isArray)) {
        throw unexpected('posts');
      }
      batch.forEach((channel, i) => {
        const post = this.latestOf(channel.id, edgeLists[i] as unknown[]);
        if (post) {
          latest.set(channel.id, post);
        }
      });
    }
    return latest;
  }

  /** The post sent last, falling back to its scheduled time when unsent. */
  private latestOf(channelId: string, edges: unknown[]): BufferPost | null {
    let latest: BufferPost | null = null;
    for (const edge of edges) {
      const post = this.toPost(isObject(edge) ? edge.node : undefined);
      // The filter already scopes to the channel; checking again means a
      // misbehaving response cannot file one brand's post under another.
      if (!post || post.channelId !== channelId) {
        continue;
      }
      // Strictly later, so Buffer's own order breaks ties.
      if (
        !latest ||
        time(post.sentAt ?? post.dueAt) > time(latest.sentAt ?? latest.dueAt)
      ) {
        latest = post;
      }
    }
    return latest;
  }

  private async query(
    query: string,
    variables: Record<string, string> = {},
  ): Promise<Raw> {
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
    // Untrusted JSON: only its outer shape is checked here, and each caller
    // checks the fields it reads.
    const body: unknown = await res.json();
    if (!isObject(body)) {
      throw unexpected('GraphQL');
    }
    // GraphQL reports failures with a 200 and an errors array. Any error is
    // treated as a failed request, so a partial answer never replaces state.
    const errors = Array.isArray(body.errors) ? body.errors : [];
    if (errors.length || !isObject(body.data)) {
      const messages = errors
        .map((error) => (isObject(error) ? text(error.message) : undefined))
        .filter(Boolean)
        .join('; ');
      throw new Error(
        `Buffer API returned errors: ${messages || 'no data in response'}`,
      );
    }
    return body.data;
  }

  /** A channel with every field it serves type-checked, or null. */
  private toChannel(raw: unknown): BufferChannel | null {
    if (!isObject(raw)) {
      return null;
    }
    const id = text(raw.id);
    const organizationId = text(raw.organizationId);
    const service = text(raw.service);
    if (!id || !organizationId || !service || typeof raw.name !== 'string') {
      return null;
    }
    return {
      id,
      organizationId,
      service,
      name: raw.name,
      displayName: text(raw.displayName),
      avatar: text(raw.avatar),
      externalLink: text(raw.externalLink),
    };
  }

  /**
   * A post with every field it serves type-checked, or null. Text may be
   * missing (an image-only post) but not some other type.
   */
  private toPost(raw: unknown): BufferPost | null {
    if (!isObject(raw)) {
      return null;
    }
    const id = text(raw.id);
    const channelId = text(raw.channelId);
    const body = raw.text ?? '';
    if (!id || !channelId || typeof body !== 'string') {
      return null;
    }
    return {
      id,
      channelId,
      text: body,
      title: isObject(raw.metadata) ? text(raw.metadata.title) : undefined,
      externalLink: text(raw.externalLink),
      sentAt: text(raw.sentAt),
      dueAt: text(raw.dueAt),
      assets: (Array.isArray(raw.assets) ? raw.assets : []).flatMap(
        (asset): BufferAsset[] =>
          isObject(asset)
            ? [
                {
                  type: text(asset.type),
                  status: text(asset.status),
                  source: text(asset.source),
                  thumbnail: text(asset.thumbnail),
                },
              ]
            : [],
      ),
      metrics: (Array.isArray(raw.metrics) ? raw.metrics : []).flatMap(
        (metric): BufferMetric[] =>
          isObject(metric) &&
          typeof metric.type === 'string' &&
          typeof metric.value === 'number' &&
          Number.isFinite(metric.value)
            ? [{ type: metric.type, value: metric.value }]
            : [],
      ),
    };
  }
}
