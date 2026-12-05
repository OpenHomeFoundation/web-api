import {
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';

import { BufferChannel, BufferClient, BufferPost } from '../buffer';
import { Brand, SOCIAL_BRANDS } from './socials.brands';

/**
 * How each Buffer service is served: the slug used in the API path and the
 * `platform` field, a display name, and whether Buffer's channel `name` is the
 * profile's handle on that network. Most slugs are Buffer's own service name;
 * the exceptions are the networks whose public name differs, so our URLs
 * follow what people call the network rather than Buffer's enum. A service
 * Buffer adds later falls back to its own name (see platformOf).
 *
 * `handle` is only true where Buffer's `name` has been seen to be the handle.
 * On Bluesky, Facebook and YouTube it is the display name ("Home Assistant"),
 * and Buffer exposes no other field holding the handle, so those profiles are
 * served without one rather than with a display name a client would render as
 * "@Home Assistant".
 */
interface Platform {
  slug: string;
  name: string;
  handle: boolean;
}

const PLATFORMS: Record<string, Platform> = {
  bluesky: { slug: 'bluesky', name: 'Bluesky', handle: false },
  facebook: { slug: 'facebook', name: 'Facebook', handle: false },
  googlebusiness: {
    slug: 'google-business',
    name: 'Google Business',
    handle: false,
  },
  instagram: { slug: 'instagram', name: 'Instagram', handle: true },
  linkedin: { slug: 'linkedin', name: 'LinkedIn', handle: true },
  mastodon: { slug: 'mastodon', name: 'Mastodon', handle: true },
  pinterest: { slug: 'pinterest', name: 'Pinterest', handle: false },
  substack: { slug: 'substack', name: 'Substack', handle: false },
  threads: { slug: 'threads', name: 'Threads', handle: false },
  tiktok: { slug: 'tiktok', name: 'TikTok', handle: false },
  twitter: { slug: 'x', name: 'X', handle: true },
  whatsapp: { slug: 'whatsapp', name: 'WhatsApp', handle: false },
  youtube: { slug: 'youtube', name: 'YouTube', handle: false },
};

export const platformOf = (service: string): Platform =>
  PLATFORMS[service] ?? {
    slug: service.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
    name: service,
    // Unverified, so not trusted to be a handle.
    handle: false,
  };

/** Empty strings from Buffer are absent values to us. */
const optional = (value: string): string | undefined =>
  value ? value : undefined;

export interface SocialPostInfo {
  /** Buffer's post ID. */
  id: string;
  /** The post's title, on the networks whose posts carry one (YouTube, Pinterest, …). */
  title?: string;
  /** The post's text. */
  content: string;
  /** The post's first image, or a video's thumbnail. */
  image?: string;
  /** The post on the network. */
  url?: string;
  /** ISO 8601 time the post was published. */
  publishedAt?: string;
  /**
   * Likes, or whatever the network calls its positive reactions. Absent until
   * the network has reported it — Buffer collects metrics once a day.
   */
  likes?: number;
  /** Comments and replies. Absent until the network has reported it. */
  comments?: number;
}

export interface SocialPlatformInfo {
  /** Platform slug, e.g. "instagram" — the last segment of /socials/:brand/:platform. */
  platform: string;
  /** Human-friendly platform name, e.g. "Instagram". */
  platformName: string;
  /**
   * The profile's handle or username on the network, without a leading "@".
   * Absent on networks where Buffer does not expose one (Bluesky, Facebook,
   * YouTube); use displayName there.
   */
  handle?: string;
  /** The profile's display name, when the network has one. */
  displayName?: string;
  /** The profile's avatar image. */
  avatar?: string;
  /** The profile on the network. */
  profileUrl?: string;
  /**
   * The most recent post published through Buffer. Posts made directly on the
   * network are invisible to Buffer, so this can be older than the profile's
   * real latest post. Absent when Buffer has sent nothing on this profile.
   */
  latestPost?: SocialPostInfo;
}

export interface SocialBrandInfo {
  /** Brand slug, e.g. "home-assistant". */
  brand: string;
  /** One entry per configured channel Buffer knows, in configuration order. */
  platforms: SocialPlatformInfo[];
  /** ISO 8601 timestamp of when this brand's served content last changed. */
  updatedAt: string;
}

/**
 * Refresh cadence. Each refresh costs three Buffer requests (organizations,
 * channels, latest posts), and every Buffer API key on an account shares one
 * budget — 600 requests a day on the Free plan. Every 30 minutes is 144 a day,
 * leaving room for anything else using the account. Metrics only change daily
 * on Buffer's side, so a new post waiting up to half an hour is the only cost.
 */
export const REFRESH_INTERVAL_MS = 30 * 60 * 1000;

/** Buffer's metric types for the two counts this API serves. */
const LIKES_METRIC = 'reactions';
const COMMENTS_METRIC = 'comments';

@Injectable()
export class SocialsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SocialsService.name);
  private readonly brandsBySlug: Map<string, Brand>;
  /** Ready-to-serve content per brand slug. */
  private readonly state = new Map<string, SocialBrandInfo>();
  /** Stable timestamp used for brands that have no state yet. */
  private readonly startedAt = new Date().toISOString();
  private refreshTimer?: ReturnType<typeof setInterval>;
  private refreshRunning = false;

  constructor(
    @Inject(SOCIAL_BRANDS) private readonly brands: readonly Brand[],
    private readonly buffer: BufferClient,
  ) {
    this.brandsBySlug = new Map(this.brands.map((b) => [b.slug, b]));
  }

  onModuleInit(): void {
    if (this.brands.length === 0) {
      // Nothing to serve, so nothing to spend Buffer's request budget on.
      this.logger.warn('SOCIAL_BRANDS is not set — /socials serves no brands');
      return;
    }
    // Deliberately not awaited: startup must not block on Buffer being
    // reachable, or on the API key being set.
    void this.refresh();
    this.refreshTimer = setInterval(
      () => void this.refresh(),
      REFRESH_INTERVAL_MS,
    );
  }

  onModuleDestroy(): void {
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
    }
  }

  getAll(): SocialBrandInfo[] {
    return this.brands.map((brand) => this.readState(brand));
  }

  getBrand(slug: string): SocialBrandInfo {
    const brand = this.brandsBySlug.get(slug);
    if (!brand) {
      // The requested slug is deliberately not echoed back: it is attacker
      // controlled, and a consumer rendering this message would inherit it.
      throw new NotFoundException('Unknown brand');
    }
    return this.readState(brand);
  }

  getPlatform(slug: string, platform: string): SocialPlatformInfo {
    const entry = this.getBrand(slug).platforms.find(
      (p) => p.platform === platform,
    );
    if (!entry) {
      throw new NotFoundException('Unknown platform for this brand');
    }
    return entry;
  }

  private readState(brand: Brand): SocialBrandInfo {
    return this.state.get(brand.slug) ?? this.defaultInfo(brand);
  }

  private defaultInfo(brand: Brand): SocialBrandInfo {
    return { brand: brand.slug, platforms: [], updatedAt: this.startedAt };
  }

  /**
   * Re-read every brand from Buffer. Runs on startup and on a timer. All
   * brands come from the same three requests, so a failure is all or nothing:
   * every brand keeps serving what it served before — stale content beats a
   * blank page — and one that has never succeeded serves an empty list.
   */
  async refresh(): Promise<void> {
    if (this.refreshRunning) {
      return;
    }
    this.refreshRunning = true;
    try {
      const organizationIds = await this.buffer.organizationIds();
      const channels = new Map(
        (await this.buffer.channels(organizationIds)).map((c) => [c.id, c]),
      );

      const configured: BufferChannel[] = [];
      for (const brand of this.brands) {
        for (const id of brand.channelIds) {
          const channel = channels.get(id);
          if (channel) {
            configured.push(channel);
          } else {
            // A disconnected or mistyped channel drops out of its brand rather
            // than failing every brand.
            this.logger.warn(
              `${brand.slug}: Buffer has no channel "${id}" — is it disconnected, or the ID mistyped?`,
            );
          }
        }
      }

      const posts = await this.buffer.latestSentPosts(configured);
      for (const brand of this.brands) {
        this.store(brand, this.toPlatforms(brand, channels, posts));
      }
    } catch (err) {
      this.logger.error(
        'Refresh failed',
        err instanceof Error ? (err.stack ?? err.message) : String(err),
      );
    } finally {
      this.refreshRunning = false;
    }
  }

  private toPlatforms(
    brand: Brand,
    channels: Map<string, BufferChannel>,
    posts: Map<string, BufferPost>,
  ): SocialPlatformInfo[] {
    const platforms: SocialPlatformInfo[] = [];
    for (const id of brand.channelIds) {
      const channel = channels.get(id);
      if (!channel) {
        continue;
      }
      const { slug, name, handle } = platformOf(channel.service);
      // /socials/:brand/:platform can only name one channel per network.
      if (platforms.some((p) => p.platform === slug)) {
        this.logger.warn(
          `${brand.slug}: more than one ${name} channel configured; serving only the first`,
        );
        continue;
      }
      const post = posts.get(id);
      platforms.push({
        platform: slug,
        platformName: name,
        handle: handle ? optional(channel.name) : undefined,
        displayName: channel.displayName,
        avatar: channel.avatar,
        profileUrl: channel.externalLink,
        latestPost: post ? toSocialPost(post) : undefined,
      });
    }
    return platforms;
  }

  private store(brand: Brand, platforms: SocialPlatformInfo[]): void {
    const previous = this.state.get(brand.slug);
    // updatedAt reports when the served content last *changed*, so clients can
    // use it for caching and change detection.
    const changed =
      !previous ||
      JSON.stringify(previous.platforms) !== JSON.stringify(platforms);
    this.state.set(brand.slug, {
      brand: brand.slug,
      platforms,
      updatedAt: changed ? new Date().toISOString() : previous.updatedAt,
    });
  }
}

/** Map a Buffer post onto the one shape every platform is served in. */
export function toSocialPost(post: BufferPost): SocialPostInfo {
  const metric = (type: string): number | undefined =>
    post.metrics.find((m) => m.type === type)?.value;
  return {
    id: post.id,
    title: post.title,
    content: post.text,
    image: imageOf(post),
    url: post.externalLink,
    publishedAt: post.sentAt ?? post.dueAt,
    likes: metric(LIKES_METRIC),
    comments: metric(COMMENTS_METRIC),
  };
}

/**
 * The first usable picture on the post: an image's own file, or a video's or
 * document's thumbnail. Assets Buffer has not finished storing are skipped,
 * since only their type and status are meaningful.
 */
function imageOf(post: BufferPost): string | undefined {
  for (const asset of post.assets) {
    if (asset.status && asset.status !== 'ready') {
      continue;
    }
    const url = asset.type === 'image' ? asset.source : asset.thumbnail;
    if (url) {
      return url;
    }
  }
  return undefined;
}
