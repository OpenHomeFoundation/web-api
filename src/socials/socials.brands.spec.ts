import { loadBrands, parseBrands } from './socials.brands';

describe('parseBrands', () => {
  it('parses slug:channelId pairs, with several channels per brand', () => {
    expect(parseBrands('home-assistant:aaa111|bbb222, esphome:ccc333')).toEqual(
      [
        { slug: 'home-assistant', channelIds: ['aaa111', 'bbb222'] },
        { slug: 'esphome', channelIds: ['ccc333'] },
      ],
    );
  });

  it('ignores stray commas, pipes and whitespace', () => {
    expect(parseBrands(' ,home-assistant: aaa111 || bbb222 ,, ')).toEqual([
      { slug: 'home-assistant', channelIds: ['aaa111', 'bbb222'] },
    ]);
  });

  it('treats unset or blank as no brands, since socials are optional', () => {
    expect(parseBrands(undefined)).toEqual([]);
    expect(parseBrands('')).toEqual([]);
    expect(parseBrands(' , ')).toEqual([]);
  });

  it.each([
    ['https://buffer.com/x:aaa', 'looks like a URL'],
    ['home-assistant', 'separated by ":"'],
    ['a:b:c', 'separated by ":"'],
    [':aaa', 'no slug'],
    ['Home_Assistant:aaa', 'lowercase letters'],
    ['home-assistant:', 'no channel IDs'],
    ['home-assistant:@homeassistant', 'bare Buffer channel ID'],
  ])('rejects %j', (raw, message) => {
    expect(() => parseBrands(raw)).toThrow(message);
  });

  it('rejects a duplicate slug', () => {
    expect(() => parseBrands('a:aaa,a:bbb')).toThrow('duplicate slug "a"');
  });

  it('rejects one channel filed under two brands, or twice under one', () => {
    expect(() => parseBrands('a:aaa,b:aaa')).toThrow('under both "a" and "b"');
    expect(() => parseBrands('a:aaa|aaa')).toThrow('twice for "a"');
  });
});

describe('loadBrands', () => {
  it('returns the parsed brands when the Buffer API key is set', () => {
    expect(loadBrands('a:aaa', 'token')).toEqual([
      { slug: 'a', channelIds: ['aaa'] },
    ]);
  });

  it('needs no key when no brands are configured', () => {
    expect(loadBrands(undefined, undefined)).toEqual([]);
    expect(loadBrands(' , ', '')).toEqual([]);
  });

  it.each([undefined, '', '  '])(
    'fails startup when brands are set but the key is %j',
    (token) => {
      expect(() => loadBrands('a:aaa', token)).toThrow(
        'SOCIAL_BRANDS is set but BUFFER_API_TOKEN is not',
      );
    },
  );
});
