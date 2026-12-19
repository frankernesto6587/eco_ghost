import { Module } from '@nestjs/common';
import { AssistantModule } from '../assistant/assistant.module';
import { TransactionsModule } from '../transactions/transactions.module';
import { TelegramController } from './telegram.controller';
import { TelegramService } from './telegram.service';
import { TelegramAccessService } from './telegram-access.service';
import { TelegramExpensesService } from './telegram-expenses.service';
import { TelegramTransportModule } from './telegram-transport.module';
import { TelegramInboxService } from './telegram-inbox.service';
import { TelegramInboxWorker } from './telegram-inbox.worker';

@Module({
  imports: [TelegramTransportModule, AssistantModule, TransactionsModule],
  controllers: [TelegramController],
  providers: [
    TelegramService, TelegramAccessService, TelegramExpensesService, TelegramInboxService, TelegramInboxWorker,
  ],
})
export class TelegramModule {}
