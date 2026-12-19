import { Module } from '@nestjs/common';
import { TransactionsModule } from '../transactions/transactions.module';
import { DebtsModule } from '../debts/debts.module';
import { ApprovalsModule } from '../approvals/approvals.module';
import { TelegramTransportModule } from '../telegram/telegram-transport.module';
import { AssistantCoreModule } from './core.module';
import { AssistantService } from './assistant.service';
import { AssistantAI, CompatibleProvider } from './providers';
import { Batches } from './batches';
import { Interactions } from './interactions';
import { Delivery } from './delivery';
import { Documents } from './documents';
import { DocumentConversation, DocumentProposalsController } from './documents/conversation';
import { FinancialCapabilities } from './capabilities';
import { Insights, ImprovementsController } from './insights';
import { Orchestrator } from './orchestrator';
import { ReviewService } from './review.service';
import { SettingsController } from './settings.controller';
import { OpenAIController } from './openai.controller';
import { DirectController } from './direct.controller';
import { QueryModule } from './queries/query.module';
import { InspectionModule } from './inspection/inspection.module';
import { AlertsModule } from './alerts/alerts.module';

@Module({
  imports: [
    AssistantCoreModule,
    TelegramTransportModule,
    TransactionsModule,
    DebtsModule,
    ApprovalsModule,
    QueryModule,
    InspectionModule,
    AlertsModule,
  ],
  controllers: [SettingsController, OpenAIController, DirectController, ImprovementsController, DocumentProposalsController],
  providers: [
    AssistantService,
    AssistantAI,
    CompatibleProvider,
    Batches,
    Interactions,
    Delivery,
    Documents,
    DocumentConversation,
    FinancialCapabilities,
    Insights,
    Orchestrator,
    ReviewService,
  ],
  exports: [AssistantService],
})
export class AssistantModule {}
