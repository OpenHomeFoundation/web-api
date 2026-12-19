import { Server } from 'node:http';

import { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { SocialBrandInfo } from '../src/socials';
import { SocialsModule } from '../src/socials/socials.module';

/**
 * A stand-in for Buffer's GraphQL API that answers the three queries the
 * client sends, keyed by operation name, the way Buffer shapes them.
 */
const CHANNELS = [
  {
    id: 'ha-ig',
    organizationId: 'org1',
    service: 'instagram',
    name: 'homeassistant',
    displayName: 'Home Assistant',
    avatar: 'https://cdn.example/ha.png',
    externalLink: 'https://www.instagram.com/homeassistant',
  },
  {
    id: 'ha-yt',
    organizationId: 'org1',
    service: 'youtube',
    // Buffer's name for a YouTube channel is its title, not its @handle.
    name: 'Home Assistant',
    displayName: 'Home Assistant',
    avatar: 'https://cdn.example/ha-yt.png',
    externalLink: 'https://www.youtube.com/channel/UCbX3YkedQunLt7EQAdVxh7w',
  },
  {
    id: 'esp-x',
    organizationId: 'org1',
    service: 'twitter',
    name: 'esphome_',
    displayName: 'ESPHome',
    avatar: 'https://cdn.example/esp.png',
    externalLink: 'https://x.com/esphome_',
  },
];

const POSTS: Record<string, unknown> = {
  'ha-ig': {
    id: 'post-ig',
    channelId: 'ha-ig',
    text: 'Home Assistant 2026.12 is here!',
    externalLink: 'https://www.instagram.com/p/abc/',
    sentAt: '2026-12-03T18:00:00.000Z',
    dueAt: '2026-12-03T18:00:00.000Z',
    assets: [
      {
        type: 'image',
        status: 'ready',
        source: 'https://cdn.example/release.jpg',
        thumbnail: 'https://cdn.example/release-thumb.jpg',
      },
    ],
    metrics: [
      { type: 'reactions', value: 412 },
      { type: 'comments', value: 37 },
      { type: 'impressions', value: 9000 },
    ],
    metadata: {},
  },
  'ha-yt': {
    id: 'post-yt',
    channelId: 'ha-yt',
    text: 'Everything new this month.',
    externalLink: 'https://www.youtube.com/watch?v=xyz',
    sentAt: '2026-12-03T19:00:00.000Z',
    dueAt: '2026-12-03T19:00:00.000Z',
    assets: [
      {
        type: 'video',
        status: 'ready',
        source: 'https://cdn.example/v.mp4',
        thumbnail: 'https://cdn.example/v.jpg',
      },
    ],
    metrics: [],
    metadata: { title: '2026.12 Release Party' },
  },
};

const fakeBuffer = async (
  input: unknown,
  init?: RequestInit,
): Promise<Response> => {
  if (String(input) !== 'https://api.buffer.com') {
    throw new Error(`unexpected fetch: ${String(input)}`);
  }
  const { query, variables } = JSON.parse(init?.body as string) as {
    query: string;
    variables: Record<string, string>;
  };
  let data: unknown;
  if (query.startsWith('query OrganizationIds')) {
    data = { account: { organizations: [{ id: 'org1' }] } };
  } else if (query.startsWith('query Channels')) {
    data = { o0: CHANNELS };
  } else if (query.startsWith('query LatestSentPosts')) {
    data = Object.fromEntries(
      Object.entries(variables)
        .filter(([name]) => name.startsWith('c'))
        .map(([name, id]) => [
          `p${name.slice(1)}`,
          { edges: POSTS[id] ? [{ node: POSTS[id] }] : [] },
        ]),
    );
  } else {
    throw new Error(`unexpected query: ${query}`);
  }
  return new Response(JSON.stringify({ data }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
};

describe('Socials (e2e)', () => {
  let app: INestApplication;
  let server: Server;
  const originalFetch = globalThis.fetch;

  beforeAll(async () => {
    // Stubbed before init() because the service calls Buffer on startup.
    globalThis.fetch = jest.fn(fakeBuffer);

    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [
            () => ({
              BUFFER_API_TOKEN: 'test-token',
              SOCIAL_BRANDS: 'home-assistant:ha-ig|ha-yt,esphome:esp-x',
            }),
          ],
        }),
        SocialsModule,
      ],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    await app.init();
    server = app.getHttpServer();

    // The startup refresh is not awaited; drive the event loop until it lands.
    for (let turn = 0; turn < 200; turn++) {
      const res = await request(server).get('/socials');
      if (
        (res.body as SocialBrandInfo[]).every((b) => b.platforms.length > 0)
      ) {
        return;
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
    throw new Error('timed out waiting for the startup refresh');
  }, 30_000);

  afterAll(async () => {
    await app?.close();
    globalThis.fetch = originalFetch;
  });

  it('GET /socials lists every brand with each platform’s latest post', async () => {
    const res = await request(server).get('/socials');

    expect(res.status).toBe(200);
    expect(
      (res.body as SocialBrandInfo[]).map((b) => ({
        brand: b.brand,
        platforms: b.platforms.map((p) => p.platform),
      })),
    ).toEqual([
      { brand: 'home-assistant', platforms: ['instagram', 'youtube'] },
      { brand: 'esphome', platforms: ['x'] },
    ]);
  });

  it('GET /socials/:brand serves every platform in the one unified shape', async () => {
    const res = await request(server).get('/socials/home-assistant');

    expect(res.status).toBe(200);
    expect(res.body.platforms).toEqual([
      {
        platform: 'instagram',
        platformName: 'Instagram',
        handle: 'homeassistant',
        displayName: 'Home Assistant',
        avatar: 'https://cdn.example/ha.png',
        profileUrl: 'https://www.instagram.com/homeassistant',
        latestPost: {
          id: 'post-ig',
          content: 'Home Assistant 2026.12 is here!',
          image: 'https://cdn.example/release.jpg',
          url: 'https://www.instagram.com/p/abc/',
          publishedAt: '2026-12-03T18:00:00.000Z',
          likes: 412,
          comments: 37,
        },
      },
      {
        platform: 'youtube',
        platformName: 'YouTube',
        displayName: 'Home Assistant',
        avatar: 'https://cdn.example/ha-yt.png',
        profileUrl: 'https://www.youtube.com/channel/UCbX3YkedQunLt7EQAdVxh7w',
        latestPost: {
          id: 'post-yt',
          title: '2026.12 Release Party',
          content: 'Everything new this month.',
          image: 'https://cdn.example/v.jpg',
          url: 'https://www.youtube.com/watch?v=xyz',
          publishedAt: '2026-12-03T19:00:00.000Z',
        },
      },
    ]);
  });

  it('GET /socials/:brand/:platform serves one platform', async () => {
    const res = await request(server).get('/socials/esphome/x');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ platform: 'x', handle: 'esphome_' });
    // Nothing sent on this channel yet.
    expect(res.body.latestPost).toBeUndefined();
  });

  it('404s an unknown brand or platform without echoing it back', async () => {
    const brand = await request(server).get('/socials/not-a-brand');
    const platform = await request(server).get('/socials/esphome/myspace');

    expect(brand.status).toBe(404);
    expect(platform.status).toBe(404);
    expect(JSON.stringify(brand.body)).not.toContain('not-a-brand');
    expect(JSON.stringify(platform.body)).not.toContain('myspace');
  });
});
