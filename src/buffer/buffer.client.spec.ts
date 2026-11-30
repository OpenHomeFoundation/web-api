import { ConfigService } from '@nestjs/config';

import {
  BUFFER_API_URL,
  BufferClient,
  LATEST_POST_CANDIDATES,
  MAX_ALIASES_PER_QUERY,
} from './buffer.client';

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

interface SentRequest {
  url: string;
  headers: Record<string, string>;
  query: string;
  variables: Record<string, string>;
}

describe('BufferClient', () => {
  let fetchMock: jest.Mock;
  let originalFetch: typeof globalThis.fetch;
  let token: string | undefined;

  const client = () =>
    new BufferClient({
      get: () => token,
    } as unknown as ConfigService);

  const sent = (call = 0): SentRequest => {
    const [url, init] = fetchMock.mock.calls[call] as [string, RequestInit];
    const body = JSON.parse(init.body as string);
    return {
      url,
      headers: init.headers as Record<string, string>,
      query: body.query,
      variables: body.variables,
    };
  };

  beforeEach(() => {
    token = 'secret-token';
    originalFetch = globalThis.fetch;
    fetchMock = jest.fn();
    globalThis.fetch = fetchMock;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('refuses to call Buffer without a token', async () => {
    token = undefined;

    await expect(client().organizationIds()).rejects.toThrow(
      'BUFFER_API_TOKEN is not set',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('posts the query with the token as a bearer credential', async () => {
    fetchMock.mockResolvedValue(
      json({
        data: { account: { organizations: [{ id: 'org1' }, null, {}] } },
      }),
    );

    await expect(client().organizationIds()).resolves.toEqual(['org1']);
    const request = sent();
    expect(request.url).toBe(BUFFER_API_URL);
    expect(request.headers.authorization).toBe('Bearer secret-token');
    expect(request.query).toContain('organizations');
  });

  it('treats a GraphQL errors array as a failure, even on a 200', async () => {
    fetchMock.mockResolvedValue(
      json({ data: null, errors: [{ message: 'Not authorized' }] }),
    );

    await expect(client().organizationIds()).rejects.toThrow('Not authorized');
  });

  it('throws on a non-2xx response', async () => {
    fetchMock.mockResolvedValue(new Response('nope', { status: 503 }));

    await expect(client().organizationIds()).rejects.toThrow(
      'Buffer API request failed: 503',
    );
  });

  it('lists channels per organization, passing IDs as variables', async () => {
    fetchMock.mockResolvedValue(
      json({
        data: {
          o0: [
            {
              id: 'ch1',
              organizationId: 'org1',
              service: 'instagram',
              name: 'homeassistant',
              displayName: '',
              avatar: 'https://example.com/a.png',
              externalLink: null,
            },
            { id: 'broken' },
          ],
          o1: [],
        },
      }),
    );

    await expect(client().channels(['org1', 'org"2'])).resolves.toEqual([
      {
        id: 'ch1',
        organizationId: 'org1',
        service: 'instagram',
        name: 'homeassistant',
        displayName: undefined,
        avatar: 'https://example.com/a.png',
        externalLink: undefined,
      },
    ]);
    const request = sent();
    expect(request.variables).toEqual({ o0: 'org1', o1: 'org"2' });
    // IDs travel as variables, never spliced into the query text.
    expect(request.query).not.toContain('org"2');
  });

  it('fetches the latest sent post per channel, batched by the alias cap', async () => {
    const channels = Array.from(
      { length: MAX_ALIASES_PER_QUERY + 1 },
      (_, i) => ({ id: `ch${i}`, organizationId: 'org1' }),
    );
    fetchMock.mockImplementation((_url: string, init: RequestInit) => {
      const { variables } = JSON.parse(init.body as string);
      const data: Record<string, unknown> = {};
      for (const [name, id] of Object.entries(variables)) {
        if (name.startsWith('c')) {
          data[`p${name.slice(1)}`] = {
            edges: [
              {
                node: {
                  id: `post-${String(id)}`,
                  channelId: id,
                  text: 'hello',
                  assets: [],
                  metrics: [],
                },
              },
            ],
          };
        }
      }
      return Promise.resolve(json({ data }));
    });

    const posts = await client().latestSentPosts(channels);

    // 31 channels at 2 variables but 1 alias each: two requests.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(posts.size).toBe(channels.length);
    expect(sent().query).toContain('status: [sent]');
    expect(sent().query).toContain(`first: ${LATEST_POST_CANDIDATES}`);
  });

  it('picks the post sent last, even when it was scheduled earlier', async () => {
    // Buffer sorts by scheduled time, so a retried post scheduled at 09:00 but
    // sent at 11:00 comes after one scheduled and sent at 10:00.
    fetchMock.mockResolvedValue(
      json({
        data: {
          p0: {
            edges: [
              {
                node: {
                  id: 'on-time',
                  channelId: 'ch1',
                  dueAt: '2026-12-03T10:00:00.000Z',
                  sentAt: '2026-12-03T10:00:05.000Z',
                },
              },
              {
                node: {
                  id: 'retried',
                  channelId: 'ch1',
                  dueAt: '2026-12-03T09:00:00.000Z',
                  sentAt: '2026-12-03T11:00:00.000Z',
                },
              },
              {
                node: {
                  id: 'unsent-time',
                  channelId: 'ch1',
                  dueAt: '2026-12-03T08:00:00.000Z',
                },
              },
            ],
          },
        },
      }),
    );

    const posts = await client().latestSentPosts([
      { id: 'ch1', organizationId: 'org1' },
    ]);

    expect(posts.get('ch1')?.id).toBe('retried');
  });

  it('falls back to the scheduled time when a post has no sentAt', async () => {
    fetchMock.mockResolvedValue(
      json({
        data: {
          p0: {
            edges: [
              {
                node: {
                  id: 'a',
                  channelId: 'ch1',
                  dueAt: '2026-12-01T00:00:00Z',
                },
              },
              {
                node: {
                  id: 'b',
                  channelId: 'ch1',
                  dueAt: '2026-12-02T00:00:00Z',
                },
              },
            ],
          },
        },
      }),
    );

    const posts = await client().latestSentPosts([
      { id: 'ch1', organizationId: 'org1' },
    ]);

    expect(posts.get('ch1')?.id).toBe('b');
  });

  it.each([
    ['organizations', { data: {} }, (c: BufferClient) => c.organizationIds()],
    [
      'organizations',
      { data: { account: { organizations: null } } },
      (c: BufferClient) => c.organizationIds(),
    ],
    [
      'channels',
      { data: { o0: [], o1: null } },
      (c: BufferClient) => c.channels(['org1', 'org2']),
    ],
    [
      'posts',
      { data: { p0: { edges: 'nope' } } },
      (c: BufferClient) =>
        c.latestSentPosts([{ id: 'ch1', organizationId: 'org1' }]),
    ],
    [
      'GraphQL',
      ['not', 'an', 'object'],
      (c: BufferClient) => c.organizationIds(),
    ],
  ])(
    'rejects a malformed %s response rather than reading it as empty',
    async (what, body, call) => {
      fetchMock.mockResolvedValue(json(body));

      await expect(call(client())).rejects.toThrow(
        `unexpected ${what} response`,
      );
    },
  );

  it('drops channels whose fields have the wrong type', async () => {
    fetchMock.mockResolvedValue(
      json({
        data: {
          o0: [
            { id: 'ch1', organizationId: 'org1', service: 7, name: 'x' },
            {
              id: 'ch2',
              organizationId: 'org1',
              service: 'mastodon',
              name: 'ok',
              avatar: { url: 'https://a' },
            },
          ],
        },
      }),
    );

    await expect(client().channels(['org1'])).resolves.toEqual([
      expect.objectContaining({ id: 'ch2', avatar: undefined }),
    ]);
  });

  it('drops posts with non-string text and wrong-typed asset URLs', async () => {
    fetchMock.mockResolvedValue(
      json({
        data: {
          p0: {
            edges: [
              {
                node: {
                  id: 'newer',
                  channelId: 'ch1',
                  text: { html: '<b>hi</b>' },
                  sentAt: '2026-12-02T00:00:00Z',
                },
              },
              {
                node: {
                  id: 'older',
                  channelId: 'ch1',
                  text: 'hi',
                  sentAt: '2026-12-01T00:00:00Z',
                  assets: [{ type: 'image', source: ['https://x'] }, null],
                },
              },
            ],
          },
        },
      }),
    );

    const posts = await client().latestSentPosts([
      { id: 'ch1', organizationId: 'org1' },
    ]);

    expect(posts.get('ch1')).toMatchObject({
      id: 'older',
      assets: [{ type: 'image', source: undefined }],
    });
  });

  it('maps a post, keeping only well-formed metrics', async () => {
    fetchMock.mockResolvedValue(
      json({
        data: {
          p0: {
            edges: [
              {
                node: {
                  id: 'post1',
                  channelId: 'ch1',
                  text: 'New release!',
                  externalLink: 'https://youtube.com/watch?v=1',
                  sentAt: '2026-12-03T18:00:00.000Z',
                  dueAt: '2026-12-03T18:00:00.000Z',
                  assets: [
                    { type: 'video', status: 'ready', thumbnail: 'https://t' },
                  ],
                  metrics: [
                    { type: 'reactions', value: 10 },
                    { type: 'comments', value: null },
                    null,
                  ],
                  metadata: { title: 'Release party' },
                },
              },
            ],
          },
        },
      }),
    );

    const posts = await client().latestSentPosts([
      { id: 'ch1', organizationId: 'org1' },
    ]);

    expect(posts.get('ch1')).toEqual({
      id: 'post1',
      channelId: 'ch1',
      text: 'New release!',
      title: 'Release party',
      externalLink: 'https://youtube.com/watch?v=1',
      sentAt: '2026-12-03T18:00:00.000Z',
      dueAt: '2026-12-03T18:00:00.000Z',
      assets: [{ type: 'video', status: 'ready', thumbnail: 'https://t' }],
      metrics: [{ type: 'reactions', value: 10 }],
    });
  });

  it('drops a post that belongs to a different channel than asked for', async () => {
    fetchMock.mockResolvedValue(
      json({
        data: {
          p0: { edges: [{ node: { id: 'post1', channelId: 'other' } }] },
        },
      }),
    );

    const posts = await client().latestSentPosts([
      { id: 'ch1', organizationId: 'org1' },
    ]);

    expect(posts.size).toBe(0);
  });
});
