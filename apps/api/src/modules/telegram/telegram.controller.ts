import {
  Controller,
  Post,
  Body,
  Headers,
  HttpCode,
  HttpStatus,
  ForbiddenException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { timingSafeEqual } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { ApiTags, ApiExcludeEndpoint } from '@nestjs/swagger';
import { Public } from '../../common/decorators';
import { TelegramInboxService } from './telegram-inbox.service';

@ApiTags('Telegram')
@Controller('telegram')
export class TelegramController {
  private readonly webhookSecret: string;

  constructor(
    private readonly inbox: TelegramInboxService,
    private readonly config: ConfigService,
  ) {
    this.webhookSecret = this.config.get<string>('TELEGRAM_WEBHOOK_SECRET', '');
  }

  @Public()
  @Post('webhook')
  @HttpCode(HttpStatus.OK)
  @ApiExcludeEndpoint()
  async webhook(
    @Body() update: Record<string, unknown>,
    @Headers('x-telegram-bot-api-secret-token') secretToken?: string,
  ) {
    // Fail closed: without a configured secret anyone could post fake updates
    const provided = Buffer.from(typeof secretToken === 'string' ? secretToken : '');
    const expected = Buffer.from(this.webhookSecret);
    if (!expected.length || provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
      throw new ForbiddenException();
    }

    try {
      await this.inbox.enqueue(update);
    } catch {
      // Telegram debe reintentar y nunca recibir errores internos del motor SQL.
      throw new ServiceUnavailableException('Telegram inbox unavailable');
    }
    return { ok: true };
  }
}
