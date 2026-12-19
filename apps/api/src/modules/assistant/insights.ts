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
export const TOOL_VERSION = 'eco-es-3';
export type Signal =
  keyof typeof opportunities | 'DECLINED' | 'RESOLVED' | 'EXTRACTED' | 'POSITIVE' | 'ACCEPTED' | 'FAILED' |
  'CLARIFY' | 'PARTIAL' | 'REUSED';

// Las plantillas son locales. No se copian preguntas, resultados ni texto del modelo
// al prompt de Codex. Una propuesta aceptada tampoco modifica el catálogo ejecutable.
const minimumCases = 3;
const readings = {
  query: {
    title: 'Consultas con filtros ambiguos o incompletos',
    task: 'Evaluar cómo identificar el filtro que falta y pedir una sola aclaración.',
    risk: 'Aplicar filtros de otro contexto',
    sources: ['queries/intent.ts', 'queries/query.service.ts', 'queries/reports.ts'],
    validate: 'Resolver las entidades en la organización y conservar solo filtros compatibles de la misma conversación.',
    tests: 'Nombres repetidos, «¿y el mes pasado?», cambio de tema y contexto vencido.',
  },
  market_spend: {
    title: 'Gastos con conversión de moneda',
    task: 'Revisar la distinción entre gasto en moneda nativa y total convertido, y la cobertura de las tasas.',
    risk: 'Presentar una conversión incompleta como total',
    sources: ['queries/market-spend.ts', '../valuation/fifo-engine.ts', '../../common/tx-filters.ts'],
    validate: 'Exigir moneda de destino inequívoca. Usar flowWhere y las tasas del día. Si faltan tasas, informar cobertura y omitir el total.',
    tests: 'Gastos MN y USD, destino ambiguo, tasa anterior, tasa ausente y redondeo por movimiento.',
  },
  simulation: {
    title: 'Simulaciones con supuestos incompletos',
    task: 'Revisar qué supuestos faltan y separar los importes hipotéticos de los saldos aprobados.',
    risk: 'Confundir proyecciones con saldos reales',
    sources: ['queries/intent.ts', 'queries/reports.ts'],
    validate: 'Identificar el escenario, pedir moneda, importe o tasa si faltan y marcar el resultado como hipótesis.',
    tests: 'Cambio sin tasa, reducción fuera de rango y pago hipotético sin modificar deudas ni cuentas.',
  },
  inspection: {
    title: 'Auditorías y conciliaciones incompletas',
    task: 'Revisar el alcance de cada inspección y qué evidencia falta para explicar las coincidencias.',
    risk: 'Señalar falsos duplicados o revelar movimientos restringidos',
    sources: ['inspection/inspection.service.ts', 'inspection/evidence.ts', '../../common/tx-filters.ts'],
    validate: 'Aplicar visibleWhere y distinguir indicios de hechos. Identificar pares vinculados y separar solicitudes pendientes de los saldos.',
    tests: 'Gastos repetidos legítimos, transferencias vinculadas y solicitudes de otro usuario sin permiso de revisión.',
  },
} as const;
type ReadKind = keyof typeof readings;
const readCode = (kind: ReadKind) => 'READ_' + kind.toUpperCase();
const isReading = (kind: string): kind is ReadKind => Object.hasOwn(readings, kind);

function proposalDrafts(code: string, count: number) {
  const kind = (Object.keys(readings) as ReadKind[]).find((k) => readCode(k) === code);
  const tool = kind ? readings[kind] : undefined;
  if (tool && count < minimumCases) return;
  const idea = tool ? [tool.title, tool.task, 'Medio', tool.risk] :
    Object.hasOwn(opportunities, code) ? opportunities[code as keyof typeof opportunities] : undefined;
  if (!idea) return;
  const [title, task, effort, risk] = idea;
  const evidence = tool
    ? count + ' consultas distintas con aclaración o respuesta parcial en ' + TOOL_VERSION + '.'
    : count + ' casos registrados.';
  const prompt = [
    'Eco · ' + title + '. ' + task,
    'Evidencia agregada de ' + evidence + ' Riesgo de ' + risk.charAt(0).toLowerCase() + risk.slice(1) + '.',
    'Usa datos sintéticos, compara con ' + TOOL_VERSION + ' y preserva permisos y PENDING.',
    ...(tool ? ['Evalúa primero si basta ampliar la lectura existente. Documenta el contrato, las pruebas y los límites.'] : []),
    'Entrega una propuesta para revisión humana, sin aplicar cambios y sin desplegar.',
  ].join(' ');
  const skillDraft = [
    '---',
    'name: eco-' + code.toLowerCase().replace(/_/g, '-'),
    'description: Evaluar ' + title.toLowerCase() + ' en Eco.',
    '---',
    prompt,
    ...(tool ? [
      'Revisa el catálogo de lecturas y la implementación actual en apps/api/src/modules/assistant/.',
      'Contrasta el comportamiento con estos casos sintéticos. ' + tool.tests,
    ] : []),
  ].join('\n');
  const toolDraft = tool ? [
    '# ' + title + ' · borrador de solo lectura',
    'Versión ' + TOOL_VERSION + ' · ' + kind + ' · revisión humana obligatoria',
    'Evidencia agregada de ' + evidence + ' Estos datos no identifican la causa.',
    'Objetivo · ' + task,
    'Fuentes relativas a apps/api/src/modules/assistant/ · ' + ['read-catalog.ts', ...tool.sources].join(', '),
    'Acceso · Configuration.recheck antes de consultar y antes de entregar en privado. Verificar organización, membresía, permisos, destino y consentimiento vigentes.',
    'Entrada · Validar los filtros tipados por código. El servidor fija el actor y la organización. Usar APP_TZ y centavos enteros. ' + tool.validate,
    'Salida · Indicar período, alcance y moneda. Distinguir RESOLVED, CLARIFY y PARTIAL. No inventar valores.',
    'Límites · Sin escrituras financieras ni aprobaciones. No enviar datos contables a modelos ni almacenar respuestas.',
    'Pruebas · Aislamiento entre organizaciones, permiso revocado y ausencia de escrituras financieras. ' + tool.tests,
  ].join('\n') : undefined;
  return { title, task, effort, risk, prompt, skillDraft, ...(toolDraft && { toolDraft }) };
}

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
      if (!inserted.count) return;
      if ((event === 'CLARIFY' || event === 'PARTIAL') && isReading(kind)) {
        const code = readCode(kind);
        // Dos lecturas simultáneas pueden cruzar el umbral. Recontar en serie
        // incluye la transacción anterior y evita duplicar una pregunta reintentada.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'insights:' + orgId + ':' + code}))`;
        const [{ count }] = await tx.$queryRaw<{ count: number }[]>`
          SELECT COUNT(DISTINCT "inputId")::integer AS count FROM "assistant_insights"
          WHERE "orgId" = ${orgId} AND "kind" = ${kind} AND "version" = ${TOOL_VERSION}
            AND "event" IN ('CLARIFY', 'PARTIAL')`;
        if (count < minimumCases) return;
        await tx.assistantProposal.upsert({
          where: { orgId_code: { orgId, code } },
          create: { orgId, code, count },
          update: { count },
        });
      } else if (Object.hasOwn(opportunities, event))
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
      proposals: proposals.flatMap((p) => {
        const drafts = proposalDrafts(p.code, p.count);
        return drafts ? [{ ...p, ...drafts }] : [];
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
