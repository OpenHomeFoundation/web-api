import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { BufferModule } from '../buffer';
import { loadBrands, SOCIAL_BRANDS } from './socials.brands';
import { SocialsController } from './socials.controller';
import { SocialsService } from './socials.service';

@Module({
  imports: [BufferModule],
  controllers: [SocialsController],
  providers: [
    {
      provide: SOCIAL_BRANDS,
      inject: [ConfigService],
      // Parsed once at startup, so malformed config, or brands without a
      // Buffer API key, fails the boot rather than every request.
      useFactory: (config: ConfigService) =>
        loadBrands(
          config.get<string>('SOCIAL_BRANDS'),
          config.get<string>('BUFFER_API_TOKEN'),
        ),
    },
    SocialsService,
  ],
})
export class SocialsModule {}
