import { ApiProperty } from '@nestjs/swagger';

import {
  SocialBrandInfo,
  SocialPlatformInfo,
  SocialPostInfo,
} from './socials.service';

/**
 * The documented shape of one post.
 *
 * The service's types are interfaces, which leave no runtime metadata for
 * `@nestjs/swagger` to read, so the served schema lives here — see
 * EventInfoResponse for the full rationale. `implements` keeps the two in step.
 */
export class SocialPostResponse implements SocialPostInfo {
  @ApiProperty({
    description: "Buffer's post ID.",
    example: '6650f1c2a1b2c3d4e5f60718',
  })
  id!: string;

  @ApiProperty({
    description:
      "The post's title, on the networks whose posts carry one (YouTube, " +
      'Pinterest, Facebook reels, Google Business events and offers).',
    example: 'Home Assistant 2026.12 Release Party',
    required: false,
  })
  title?: string;

  @ApiProperty({
    description: "The post's text.",
    example: 'Home Assistant 2026.12 is here! 🎉',
  })
  content!: string;

  @ApiProperty({
    description: "The post's first image, or a video's thumbnail.",
    example: 'https://buffer-media-uploads.s3.amazonaws.com/example.jpg',
    required: false,
  })
  image?: string;

  @ApiProperty({
    description: 'The post on the network.',
    example: 'https://www.instagram.com/p/ABC123/',
    required: false,
  })
  url?: string;

  @ApiProperty({
    description: 'ISO 8601 time the post was published.',
    example: '2026-12-03T18:00:00.000Z',
    format: 'date-time',
    required: false,
  })
  publishedAt?: string;

  @ApiProperty({
    description:
      'Likes, or the network’s equivalent positive reactions. Absent until ' +
      'the network has reported it: Buffer collects metrics once a day, so a ' +
      'post can go up to a day without counts. Absent means unknown, not zero.',
    example: 412,
    required: false,
  })
  likes?: number;

  @ApiProperty({
    description:
      'Comments and replies. Absent until the network has reported it, like ' +
      '"likes".',
    example: 37,
    required: false,
  })
  comments?: number;
}

/** The documented shape of one brand's profile on one network. */
export class SocialPlatformResponse implements SocialPlatformInfo {
  @ApiProperty({
    description:
      'Platform slug, as used in /socials/:brand/:platform: bluesky, ' +
      'facebook, google-business, instagram, linkedin, mastodon, pinterest, ' +
      'substack, threads, tiktok, whatsapp, x or youtube.',
    example: 'instagram',
  })
  platform!: string;

  @ApiProperty({
    description: 'Human-friendly platform name.',
    example: 'Instagram',
  })
  platformName!: string;

  @ApiProperty({
    description:
      "The profile's handle or username on the network, without a leading " +
      '"@". Absent on networks where Buffer does not expose one (Bluesky, ' +
      'Facebook, YouTube); use displayName there.',
    example: 'homeassistant',
    required: false,
  })
  handle?: string;

  @ApiProperty({
    description: "The profile's display name, when the network has one.",
    example: 'Home Assistant',
    required: false,
  })
  displayName?: string;

  @ApiProperty({
    description: "The profile's avatar image.",
    required: false,
  })
  avatar?: string;

  @ApiProperty({
    description: 'The profile on the network.',
    example: 'https://www.instagram.com/homeassistant',
    required: false,
  })
  profileUrl?: string;

  @ApiProperty({
    description:
      'The most recent post published through Buffer. Posts made directly on ' +
      'the network are invisible to Buffer, so this can be older than the ' +
      "profile's real latest post. Absent when Buffer has sent nothing on " +
      'this profile.',
    type: SocialPostResponse,
    required: false,
  })
  latestPost?: SocialPostResponse;
}

/** The documented shape of one brand and its profiles. */
export class SocialBrandResponse implements SocialBrandInfo {
  @ApiProperty({ description: 'Brand slug.', example: 'home-assistant' })
  brand!: string;

  @ApiProperty({
    description:
      'One entry per network the brand is on, in configuration order. Empty ' +
      'until the first successful read from Buffer.',
    type: SocialPlatformResponse,
    isArray: true,
  })
  platforms!: SocialPlatformResponse[];

  @ApiProperty({
    description:
      "ISO 8601 timestamp of when this brand's served content last changed.",
    example: '2026-12-03T18:30:00.000Z',
    format: 'date-time',
  })
  updatedAt!: string;
}
