import { Module } from '@nestjs/common';

import { BufferClient } from './buffer.client';

/**
 * The Buffer API client, shared by whichever feature modules read from
 * Buffer. Feature modules import this rather than talking to api.buffer.com
 * themselves, so the key handling and transport live in one place.
 */
@Module({
  providers: [BufferClient],
  exports: [BufferClient],
})
export class BufferModule {}
