export interface Brand {
  /** URL-safe identifier used in the API path, e.g. "home-assistant". */
  slug: string;
  /** The Buffer channel IDs whose posts this brand serves, in config order. */
  channelIds: string[];
}

/** DI token for the parsed, validated brand list. */
export const SOCIAL_BRANDS = Symbol('SOCIAL_BRANDS');

/** Slugs appear in the API path, so keep them unambiguous. */
const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * What a Buffer channel ID may contain: letters, digits, underscores and
 * hyphens, and at least one alphanumeric. Enforced so a pasted URL or handle
 * fails the deploy rather than silently matching no channel.
 */
const CHANNEL_ID_PATTERN = /^(?=.*[A-Za-z0-9])[A-Za-z0-9_-]+$/;

const ENV_VAR = 'SOCIAL_BRANDS';
const TOKEN_ENV_VAR = 'BUFFER_API_TOKEN';
const FORMAT =
  'expected a comma-separated list of slug:channelId pairs, with several channel IDs for one brand separated by "|"';

/**
 * Parse the brands to serve out of the SOCIAL_BRANDS environment variable,
 * e.g. `home-assistant:64a1…|64a2…,esphome:64b1…`. Adding or removing a brand,
 * or a brand's channel, is a config change, not a code change.
 *
 * Each entry pairs the slug this API serves the brand under with the Buffer
 * channels that are that brand's profiles. Buffer has no notion of a brand —
 * one organization usually holds every profile — so the grouping has to be
 * stated here. Platform names, handles and avatars are read from Buffer at
 * runtime, so they are deliberately not configured.
 *
 * Unset or blank means no brands: unlike the livestream and events lists,
 * socials are optional, so a deployment that has not set up Buffer still
 * boots and serves an empty /socials. Anything set but malformed throws, so a
 * typo fails the deploy loudly rather than quietly dropping a brand.
 */
export function parseBrands(raw: string | undefined): Brand[] {
  // A trailing or doubled comma is a typo, not a brand.
  const entries = (raw ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);

  const brands = entries.map(toBrand);
  const slugs = new Set<string>();
  const owners = new Map<string, string>();
  for (const { slug, channelIds } of brands) {
    if (slugs.has(slug)) {
      throw new Error(`${ENV_VAR} has a duplicate slug "${slug}"`);
    }
    slugs.add(slug);
    for (const id of channelIds) {
      // One profile filed under two brands would show the same post as both.
      const owner = owners.get(id);
      if (owner !== undefined) {
        throw new Error(
          owner === slug
            ? `${ENV_VAR} lists channel "${id}" twice for "${slug}"`
            : `${ENV_VAR} lists channel "${id}" under both "${owner}" and "${slug}"`,
        );
      }
      owners.set(id, slug);
    }
  }
  return brands;
}

/**
 * The brands to serve, checked against the rest of the socials configuration
 * at startup. Brands are read through Buffer, so configuring any without
 * BUFFER_API_TOKEN fails the boot, rather than starting a service that logs an
 * error every refresh and serves every brand empty.
 */
export function loadBrands(
  raw: string | undefined,
  token: string | undefined,
): Brand[] {
  const brands = parseBrands(raw);
  if (brands.length > 0 && !token?.trim()) {
    throw new Error(
      `${ENV_VAR} is set but ${TOKEN_ENV_VAR} is not: the brands are read from Buffer, so set the Buffer API key or unset ${ENV_VAR}`,
    );
  }
  return brands;
}

function toBrand(entry: string, index: number): Brand {
  const at = `${ENV_VAR}[${index}] "${entry}"`;

  if (entry.includes('://')) {
    throw new Error(
      `${at} looks like a URL — use a slug and bare Buffer channel IDs, e.g. home-assistant:64a1b2c3d4e5f6a7b8c9d0e1`,
    );
  }

  const parts = entry.split(':');
  if (parts.length !== 2) {
    throw new Error(
      `${at} must be one slug and its channel IDs separated by ":" — ${FORMAT}`,
    );
  }

  const slug = parts[0].trim();
  if (!slug) {
    throw new Error(`${at} has no slug before the ":"`);
  }
  if (!SLUG_PATTERN.test(slug)) {
    throw new Error(
      `${at} slug "${slug}" must be lowercase letters, digits and single hyphens — it appears in the API path`,
    );
  }

  const channelIds = parts[1]
    .split('|')
    .map((id) => id.trim())
    .filter(Boolean);
  if (channelIds.length === 0) {
    throw new Error(`${at} has no channel IDs after the ":"`);
  }
  for (const id of channelIds) {
    if (!CHANNEL_ID_PATTERN.test(id)) {
      throw new Error(
        `${at} channel ID "${id}" must be a bare Buffer channel ID — letters, digits, underscores and hyphens only`,
      );
    }
  }

  return { slug, channelIds };
}
