import { Logger, NotFoundException } from '@nestjs/common';

import { BufferChannel, BufferClient, BufferPost, ChannelRef } from '../buffer';
import { Brand } from './socials.brands';
import { SocialsService, toSocialPost } from './socials.service';

const BRANDS: Brand[] = [
  { slug: 'home-assistant', channelIds: ['ha-ig', 'ha-x', 'ha-gone'] },
  { slug: 'esphome', channelIds: ['esp-bsky'] },
];

const channel = (
  id: string,
  service: string,
  overrides: Partial<BufferChannel> = {},
): BufferChannel => ({
  id,
  organizationId: 'org1',
  service,
  name: `${id}-handle`,
  displayName: `${id} display`,
  avatar: `https://cdn.example/${id}.png`,
  externalLink: `https://social.example/${id}`,
  ...overrides,
});

const post = (
  channelId: string,
  overrides: Partial<BufferPost> = {},
): BufferPost => ({
  id: `${channelId}-post`,
  channelId,
  text: `Latest from ${channelId}`,
  externalLink: `https://social.example/${channelId}/1`,
  sentAt: '2026-12-01T10:00:00.000Z',
  dueAt: '2026-12-01T09:59:00.000Z',
  assets: [],
  metrics: [],
  ...overrides,
});

/** Stand-in for Buffer whose answers tests change between refreshes. */
class FakeBuffer {
  channelList: BufferChannel[] = [
    channel('ha-ig', 'instagram'),
    channel('ha-x', 'twitter'),
    channel('esp-bsky', 'bluesky'),
    channel('unconfigured', 'facebook'),
  ];
  posts = new Map<string, BufferPost>([
    [
      'ha-ig',
      post('ha-ig', {
        metrics: [
          { type: 'reactions', value: 5 },
          { type: 'comments', value: 2 },
        ],
      }),
    ],
    ['esp-bsky', post('esp-bsky')],
  ]);
  failing = false;
  askedForPosts: ChannelRef[] = [];

  organizationIds = jest.fn(() => this.answer(['org1']));
  channels = jest.fn(() => this.answer(this.channelList));
  latestSentPosts = jest.fn((refs: ChannelRef[]) => {
    this.askedForPosts = refs;
    return this.answer(this.posts);
  });

  private answer<T>(value: T): Promise<T> {
    return this.failing
      ? Promise.reject(new Error('Buffer is down'))
      : Promise.resolve(value);
  }
}

describe('SocialsService', () => {
  let buffer: FakeBuffer;
  let service: SocialsService;

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    buffer = new FakeBuffer();
    service = new SocialsService(BRANDS, buffer as unknown as BufferClient);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('lists every brand, empty, before the first refresh', () => {
    expect(service.getAll()).toEqual([
      expect.objectContaining({ brand: 'home-assistant', platforms: [] }),
      expect.objectContaining({ brand: 'esphome', platforms: [] }),
    ]);
  });

  it("serves each brand's channels in config order with their latest post", async () => {
    await service.refresh();

    const ha = service.getBrand('home-assistant');
    expect(ha.platforms.map((p) => p.platform)).toEqual(['instagram', 'x']);
    expect(ha.platforms[0]).toEqual({
      platform: 'instagram',
      platformName: 'Instagram',
      handle: 'ha-ig-handle',
      displayName: 'ha-ig display',
      avatar: 'https://cdn.example/ha-ig.png',
      profileUrl: 'https://social.example/ha-ig',
      latestPost: {
        id: 'ha-ig-post',
        title: undefined,
        content: 'Latest from ha-ig',
        image: undefined,
        url: 'https://social.example/ha-ig/1',
        publishedAt: '2026-12-01T10:00:00.000Z',
        likes: 5,
        comments: 2,
      },
    });
    // A channel with nothing sent is listed without a post.
    expect(ha.platforms[1].latestPost).toBeUndefined();
  });

  it('serves a handle only on networks where Buffer exposes one', async () => {
    await service.refresh();

    expect(service.getPlatform('home-assistant', 'x').handle).toBe(
      'ha-x-handle',
    );
    // Buffer's name for a Bluesky channel is its display name, not a handle.
    const bluesky = service.getPlatform('esphome', 'bluesky');
    expect(bluesky.handle).toBeUndefined();
    expect(bluesky.displayName).toBe('esp-bsky display');
  });

  it('only asks Buffer for posts on configured channels it knows', async () => {
    await service.refresh();

    expect(buffer.askedForPosts.map((c) => c.id)).toEqual([
      'ha-ig',
      'ha-x',
      'esp-bsky',
    ]);
  });

  it('serves one platform of one brand', async () => {
    await service.refresh();

    expect(service.getPlatform('esphome', 'bluesky').latestPost?.id).toBe(
      'esp-bsky-post',
    );
  });

  it('404s an unknown brand, and a platform the brand is not on', async () => {
    await service.refresh();

    expect(() => service.getBrand('nope')).toThrow(NotFoundException);
    expect(() => service.getPlatform('esphome', 'instagram')).toThrow(
      NotFoundException,
    );
  });

  it('keeps serving the last good content when Buffer fails', async () => {
    await service.refresh();
    const before = service.getAll();

    buffer.failing = true;
    await service.refresh();

    expect(service.getAll()).toEqual(before);
  });

  it('only moves updatedAt when the served content changes', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-01T12:00:00Z') });
    try {
      await service.refresh();
      const first = service.getBrand('esphome').updatedAt;

      jest.setSystemTime(new Date('2026-12-01T12:30:00Z'));
      await service.refresh();
      expect(service.getBrand('esphome').updatedAt).toBe(first);

      buffer.posts.set('esp-bsky', post('esp-bsky', { id: 'newer' }));
      jest.setSystemTime(new Date('2026-12-01T13:00:00Z'));
      await service.refresh();
      expect(service.getBrand('esphome').updatedAt).toBe(
        '2026-12-01T13:00:00.000Z',
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('serves only the first of two channels on the same network', async () => {
    const twoIg = new SocialsService(
      [{ slug: 'b', channelIds: ['ig1', 'ig2'] }],
      buffer as unknown as BufferClient,
    );
    buffer.channelList = [
      channel('ig1', 'instagram'),
      channel('ig2', 'instagram'),
    ];

    await twoIg.refresh();

    expect(twoIg.getBrand('b').platforms.map((p) => p.handle)).toEqual([
      'ig1-handle',
    ]);
  });
});

describe('toSocialPost', () => {
  it('uses an image asset’s own file, skipping assets still processing', () => {
    expect(
      toSocialPost(
        post('c', {
          assets: [
            { type: 'image', status: 'processing', source: 'https://wip' },
            {
              type: 'image',
              status: 'ready',
              source: 'https://img',
              thumbnail: 'https://thumb',
            },
          ],
        }),
      ).image,
    ).toBe('https://img');
  });

  it('uses a video’s thumbnail', () => {
    expect(
      toSocialPost(
        post('c', {
          assets: [
            {
              type: 'video',
              status: 'ready',
              source: 'https://mp4',
              thumbnail: 'https://thumb',
            },
          ],
        }),
      ).image,
    ).toBe('https://thumb');
  });

  it('leaves likes and comments absent, not zero, until reported', () => {
    const mapped = toSocialPost(post('c'));
    expect(mapped.likes).toBeUndefined();
    expect(mapped.comments).toBeUndefined();
  });

  it('falls back to the scheduled time when there is no sent time', () => {
    expect(toSocialPost(post('c', { sentAt: undefined })).publishedAt).toBe(
      '2026-12-01T09:59:00.000Z',
    );
  });
});
