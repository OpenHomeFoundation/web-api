import { Controller, Get, Param } from '@nestjs/common';
import {
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';

import {
  SocialBrandResponse,
  SocialPlatformResponse,
} from './socials.response';
import { SocialsService } from './socials.service';

const BRAND_PARAM = {
  name: 'brand',
  description: 'Slug of a configured brand, as served in the "brand" field.',
  example: 'home-assistant',
};

@ApiTags('socials')
@Controller('socials')
export class SocialsController {
  constructor(private readonly socials: SocialsService) {}

  @Get()
  @ApiOperation({
    summary: 'List every brand with the latest post on each of its networks',
    description:
      'One entry per configured brand, in configuration order. A brand with ' +
      'nothing to report is still listed, with an empty platform list.',
  })
  @ApiOkResponse({
    description: 'Every brand and its latest posts.',
    type: SocialBrandResponse,
    isArray: true,
  })
  getAll(): SocialBrandResponse[] {
    return this.socials.getAll();
  }

  @Get(':brand')
  @ApiOperation({
    summary: "Get one brand's latest post on each of its networks",
  })
  @ApiParam(BRAND_PARAM)
  @ApiOkResponse({
    description: "The brand's networks and their latest posts.",
    type: SocialBrandResponse,
  })
  @ApiNotFoundResponse({
    description: 'No brand is configured with that slug.',
  })
  getBrand(@Param('brand') brand: string): SocialBrandResponse {
    return this.socials.getBrand(brand);
  }

  @Get(':brand/:platform')
  @ApiOperation({
    summary: "Get one brand's latest post on one network",
  })
  @ApiParam(BRAND_PARAM)
  @ApiParam({
    name: 'platform',
    description: 'Platform slug, as served in the "platform" field.',
    example: 'instagram',
  })
  @ApiOkResponse({
    description: "The brand's profile on that network and its latest post.",
    type: SocialPlatformResponse,
  })
  @ApiNotFoundResponse({
    description:
      'No brand is configured with that slug, or the brand is not on that network.',
  })
  getPlatform(
    @Param('brand') brand: string,
    @Param('platform') platform: string,
  ): SocialPlatformResponse {
    return this.socials.getPlatform(brand, platform);
  }
}
