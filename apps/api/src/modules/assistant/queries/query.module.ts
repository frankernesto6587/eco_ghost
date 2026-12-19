import { Module } from '@nestjs/common';
import { AnalyticsModule } from '../../analytics/analytics.module';
import { ApprovalsModule } from '../../approvals/approvals.module';
import { BudgetsModule } from '../../budgets/budgets.module';
import { DebtsModule } from '../../debts/debts.module';
import { QueryService } from './query.service';

@Module({
  imports: [AnalyticsModule, ApprovalsModule, BudgetsModule, DebtsModule],
  providers: [QueryService],
  exports: [QueryService],
})
export class QueryModule {}
