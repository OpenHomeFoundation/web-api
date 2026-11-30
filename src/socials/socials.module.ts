import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { BufferModule } from '../buffer';
import { parseBrands, SOCIAL_BRANDS } from './socials.brands';
import { SocialsController } from './socials.controller';
import { SocialsService } from './socials.service';

@Module({
  imports: [BufferModule],
  controllers: [SocialsController],
  providers: [
    {
      provide: SOCIAL_BRANDS,
      inject: [ConfigService],
      // Parsed once at startup, so malformed config fails the boot rather than
      // every request.
      useFactory: (config: ConfigService) =>
        parseBrands(config.get<string>('SOCIAL_BRANDS')),
    },
    SocialsService,
  ],
})
export class SocialsModule {}
