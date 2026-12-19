import { Module } from '@nestjs/common';
import { BudgetsModule } from '../../budgets/budgets.module';
import { InspectionModule } from '../inspection/inspection.module';
import { QueryModule } from '../queries/query.module';
import { AlertsController } from './alerts.controller';
import { AlertsService } from './alerts.service';
import { AlertsWorker } from './alerts.worker';
import { AlertEvaluator } from './evaluate';

@Module({
  imports: [BudgetsModule, InspectionModule, QueryModule],
  controllers: [AlertsController],
  providers: [AlertsService, AlertsWorker, AlertEvaluator],
  exports: [AlertsService],
})
export class AlertsModule {}
