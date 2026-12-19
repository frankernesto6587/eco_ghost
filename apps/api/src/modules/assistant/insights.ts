import { Body, Controller, Get, Injectable, Param, Patch, UseGuards } from '@nestjs/common';
import { Role } from '@prisma/client';
import { CurrentUser, OrgId, Roles } from '../../common/decorators';
import { RolesGuard } from '../../common/guards';
import { Access, Configuration, object, valid } from './configuration';

const opportunities = {
  UNRESOLVED: [
    'Consultas sin resolver',
    'Añadir ejemplos sintéticos al registro de consultas y cubrir filtros ausentes.',
    'Medio',
    'Permisos y contexto',
  ],
  INVALID: [
    'Respuestas de modelo incompatibles',
    'Comparar el esquema y las versiones de extracción con el corpus de pruebas.',
    'Medio',
    'Importes incorrectos',
  ],
  UNAVAILABLE: [
    'Proveedor no disponible',
    'Comparar tasa de fallos, tiempos y proveedores de respaldo autorizados.',
    'Medio',
    'Privacidad y disponibilidad',
  ],
  LIMIT: [
    'Consumo y presupuesto',
    'Revisar las reservas y las consultas repetidas antes de cambiar límites o modelos.',
    'Bajo',
    'Costes',
  ],
  CORRECTED: [
    'Correcciones frecuentes',
    'Revisar el reconocimiento de campos con casos sintéticos y alias confirmados.',
    'Medio',
    'Interpretación financiera',
  ],
  FALSE_POSITIVE: [
    'Avisos de duplicado incorrectos',
    'Recalibrar la confianza con duplicados y gastos legítimos similares.',
    'Alto',
    'Omitir anomalías',
  ],
  SLOW: [
    'Latencia elevada',
    'Medir la latencia por etapa y comparar versiones sin enviar datos reales.',
    'Medio',
    'Rendimiento',
  ],
  NEGATIVE: [
    'Valoraciones negativas',
    'Revisar el alcance de las respuestas y el formato en el móvil.',
    'Bajo',
    'Experiencia de uso',
  ],
} as const;
export const TOOL_VERSION = 'eco-es-1';
export type Signal =
  keyof typeof opportunities | 'DECLINED' | 'RESOLVED' | 'EXTRACTED' | 'POSITIVE' | 'ACCEPTED' | 'FAILED';

@Injectable()
export class Insights {
  constructor(private readonly config: Configuration) {}
  async record(a: Access, inputId: string, kind: string, event: Signal, durationMs = 0) {
    const { orgId, userId } = a;
    await this.config.db.$transaction(async (tx) => {
      const inserted = await tx.assistantInsight.createMany({
        skipDuplicates: true,
        data: [{ orgId, userId, inputId, kind, event, version: TOOL_VERSION, durationMs }],
      });
      if (inserted.count && Object.hasOwn(opportunities, event))
        await tx.assistantProposal.upsert({
          where: { orgId_code: { orgId, code: event } },
          create: { orgId, code: event },
          update: { count: { increment: 1 } },
        });
    });
  }
}

@Controller('assistant/improvements')
@UseGuards(RolesGuard)
@Roles(Role.OWNER)
export class ImprovementsController {
  constructor(private readonly config: Configuration) {}
  @Get()
  async list(@OrgId() orgId: string) {
    const db = this.config.db;
    const [metrics, proposals, usage] = await Promise.all([
      db.assistantInsight.groupBy({
        by: ['kind', 'event', 'version'],
        where: { orgId },
        _count: true,
        _avg: { durationMs: true },
      }),
      db.assistantProposal.findMany({ where: { orgId }, orderBy: { count: 'desc' } }),
      db.assistantUsage.groupBy({
        by: ['model', 'stage'],
        where: { orgId },
        _sum: { costMicros: true, units: true },
        _avg: { elapsedMs: true },
        _count: true,
      }),
    ]);
    return {
      metrics,
      usage,
      proposals: proposals
        .filter((p) => Object.hasOwn(opportunities, p.code))
        .map((p) => {
          const [title, task, effort, risk] = opportunities[p.code as keyof typeof opportunities];
          const prompt =
            'Eco · ' +
            title +
            '. ' +
            task +
            ' Evidencia agregada de ' +
            p.count +
            ' casos. Riesgo de ' +
            risk.toLowerCase() +
            '. Usa datos sintéticos, compara con ' +
            TOOL_VERSION +
            ' y preserva permisos y PENDING. Entrega una propuesta para revisión, sin desplegar.';
          return {
            ...p,
            title,
            task,
            effort,
            risk,
            prompt,
            skillDraft: [
              '---',
              'name: eco-' + p.code.toLowerCase().replace(/_/g, '-'),
              'description: Evaluar ' + title.toLowerCase() + ' en Eco.',
              '---',
              prompt,
            ].join('\n'),
          };
        }),
    };
  }
  @Patch(':id')
  async review(
    @OrgId() orgId: string,
    @CurrentUser('id') userId: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    valid(object(body) && (body.status === 'ACCEPTED' || body.status === 'REJECTED' || body.status === 'OPEN'));
    const status = body.status;
    return this.config.db.$transaction(async (tx) => {
      const saved = await tx.assistantProposal.updateMany({ where: { id, orgId }, data: { status } });
      valid(saved.count === 1);
      await tx.auditLog.create({
        data: { orgId, userId, action: 'ASSISTANT_PROPOSAL_' + status, entity: 'AssistantProposal', entityId: id },
      });
      return { status };
    });
  }
}
