import { Global, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { TelegramClient } from './telegram.client';
import { TelegramNotificationsService } from './telegram-notifications.service';

@Global()
@Module({
  imports: [ConfigModule],
  providers: [TelegramClient, TelegramNotificationsService],
  exports: [TelegramClient, TelegramNotificationsService],
})
export class TelegramTransportModule {}
