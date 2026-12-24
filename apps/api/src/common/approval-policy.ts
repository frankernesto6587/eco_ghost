import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { Prisma, Role, Transaction, TransactionStatus } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { canApprove } from './tx-filters';

export interface Leg {
  currency: string;
  amount: number;
}

/** Solo lo construye el servidor. No se admite en un DTO HTTP ni en la salida del modelo. */
export interface TelegramOrigin {
  source: 'telegram';
  telegramId: bigint;
  aiOperationId?: string;
  telegramExpenseId?: string;
  consentScope?: string | null;
}

/** Revalida la ruta r para el titular del consentimiento p en la consulta final.
 * La identidad de Telegram debe proceder del vínculo actual con users.
 */
export function authorizedTelegramRoute(telegramId: bigint | Prisma.Sql) {
  return Prisma.sql`((r."chatId" < 0 AND r."privateUserId" IS NULL)
    OR (r."chatId" > 0 AND r."threadId" = 0 AND r."chatId" = ${telegramId}
      AND r."privateUserId" = p."userId"))`;
}

type Member = { role: Role; autoApprove: boolean; autoApproveLimits: Prisma.JsonValue | null };

export function decideStatus(member: Member, legs: Leg[], aiAssisted = false, manualPending = false): TransactionStatus {
  // La procedencia de la propuesta sobrevive a cualquier cambio de canal, rol o tope.
  if (aiAssisted || manualPending) return TransactionStatus.PENDING;
  if (canApprove(member.role)) return TransactionStatus.APPROVED;
  if (member.role !== Role.ACCOUNTANT || !member.autoApprove) return TransactionStatus.PENDING;

  const limits = (member.autoApproveLimits ?? {}) as Record<string, number>;
  if (Object.keys(limits).length === 0) return TransactionStatus.APPROVED;
  const within = legs.every((l) => typeof limits[l.currency] === 'number' && l.amount <= limits[l.currency]);
  return within ? TransactionStatus.APPROVED : TransactionStatus.PENDING;
}

/** Evita que un cambio de rol o desvinculación ocurra entre la comprobación y la escritura. */
export async function lockWriter(db: Prisma.TransactionClient, orgId: string, userId: string, telegramId?: bigint) {
  const [member] = await db.$queryRaw<(Member & { telegramId: bigint | null })[]>`
    SELECT m."role", m."autoApprove", m."autoApproveLimits", u."telegramId"
    FROM "org_members" m JOIN "users" u ON u.id = m."userId"
    WHERE m."orgId" = ${orgId} AND m."userId" = ${userId}
    FOR SHARE OF m, u`;
  if (!member || member.role === Role.VIEWER || (telegramId !== undefined && member.telegramId !== telegramId)) {
    throw new ForbiddenException('No tienes permiso vigente para registrar operaciones en esta organización');
  }
  return member;
}

export async function decideStatusFor(
  db: Prisma.TransactionClient,
  orgId: string,
  userId: string,
  legs: Leg[],
  origin?: TelegramOrigin,
  deferApproval = false,
): Promise<TransactionStatus> {
  if (typeof deferApproval !== 'boolean' || (deferApproval && origin)) {
    throw new BadRequestException('Opción de aprobación no válida para este origen');
  }
  if (origin && (origin.source !== 'telegram' || typeof origin.telegramId !== 'bigint' ||
      (origin.aiOperationId !== undefined && !origin.aiOperationId?.trim()) ||
      (!origin.aiOperationId && !origin.telegramExpenseId?.trim()) ||
      (origin.aiOperationId && origin.telegramExpenseId))) {
    throw new BadRequestException('Origen de la operación no válido');
  }
  const member = await lockWriter(db, orgId, userId, origin?.telegramId);
  if (deferApproval && !canApprove(member.role)) {
    throw new ForbiddenException('Solo un propietario o administrador puede aplazar la aprobación');
  }
  if (origin?.aiOperationId) {
    if (!origin.consentScope) throw new ForbiddenException('Consentimiento de IA requerido');
    // Solo SENDING refleja una confirmación explícita. Al repetir un envío, el
    // primer commit cambia el estado y la segunda transacción no encuentra fila.
    const [draft] = await db.$queryRaw<{ currency: string | null; toCurrency: string | null }[]>`
      SELECT d.data #>> '{fields,currency}' AS currency, d.data #>> '{fields,toCurrency}' AS "toCurrency"
      FROM assistant_drafts d
      JOIN assistant_batches b ON b.id = d."batchId"
      JOIN assistant_inputs i ON i.id = d."inputId"
      JOIN assistant_routes r ON r."orgId" = b."orgId" AND r."chatId" = b."chatId" AND r."threadId" = b."threadId"
      JOIN assistant_settings s ON s."orgId" = b."orgId" AND s.enabled
      JOIN assistant_preferences p ON p."orgId" = b."orgId" AND p."userId" = b."userId"
      WHERE d.id = ${origin.aiOperationId} AND d.state = 'SENDING' AND d."entryId" IS NULL
        AND ${authorizedTelegramRoute(origin.telegramId)}
        AND p."consentAt" IS NOT NULL AND p."consentScope" = ${origin.consentScope}
        AND b.state = 'ACTIVE' AND b."expiresAt" > NOW()
        AND b."orgId" = ${orgId} AND b."userId" = ${userId}
        AND i."orgId" = b."orgId" AND i."userId" = b."userId"
        AND i."chatId" = b."chatId" AND i."threadId" = b."threadId"
        AND (cardinality(s."allowedUsers") = 0 OR b."userId" = ANY(s."allowedUsers"))
      FOR UPDATE OF d FOR SHARE OF b, i, r, s, p`;
    if (!draft) throw new ConflictException('El borrador no está confirmado, ha caducado o ya se ha enviado');
    // El usuario confirmó estas monedas antes de la entrega asíncrona. Solo
    // en una transferencia se puede omitir la moneda idéntica del destino.
    if (draft.currency !== legs[0]?.currency ||
        (legs.length === 2 ? (draft.toCurrency ?? draft.currency) !== legs[1].currency : draft.toCurrency !== null)) {
      throw new ConflictException('La moneda de la cuenta ha cambiado. Revisa el borrador antes de enviarlo.');
    }
  }
  return decideStatus(member, legs, origin?.aiOperationId !== undefined, deferApproval);
}

export function statusFields(status: TransactionStatus, userId: string) {
  const now = new Date();
  return status === TransactionStatus.APPROVED
    ? { status, reviewedBy: userId, reviewedAt: now }
    : { status, submittedAt: now };
}

/** El identificador único de reintento se guarda únicamente en la cabecera del par. */
export function originFields(origin?: TelegramOrigin, head = true) {
  return {
    source: origin?.source,
    aiAssisted: origin?.aiOperationId !== undefined,
    ...(head && { aiOperationId: origin?.aiOperationId, telegramExpenseId: origin?.telegramExpenseId }),
  };
}

export async function enqueueApprovalChange(db: Prisma.TransactionClient, entry: Pick<Transaction, 'orgId' | 'id' | 'aiAssisted'>) {
  if (entry.aiAssisted) await db.telegramOutbox.create({ data: { orgId: entry.orgId, entryId: entry.id } });
}

export async function recordSubmission(db: Prisma.TransactionClient, entry: Transaction) {
  if (entry.aiOperationId) {
    const result = await db.assistantDraft.updateMany({
      where: { id: entry.aiOperationId, state: 'SENDING', entryId: null },
      data: { state: 'SUBMITTED', entryId: entry.id },
    });
    if (result.count !== 1) throw new ConflictException('La solicitud ya no está disponible');
  }
  await db.auditLog.create({
    data: {
      action: 'CREATE', entity: 'Transaction', entityId: entry.id, userId: entry.createdBy, orgId: entry.orgId,
      metadata: {
        type: entry.type, status: entry.status, source: entry.source, aiOperationId: entry.aiOperationId,
        ...(entry.manualPending && { manualPending: true }),
        telegramExpenseId: entry.telegramExpenseId, debtId: entry.debtId, linkedTransactionId: entry.linkedTransactionId,
      },
    },
  });
  await enqueueApprovalChange(db, entry);
}

/** Telegram invoca servicios directamente y no pasa por ValidationPipe. */
export function assertFinancialDto<T extends object>(type: new () => T, dto: T) {
  if (!dto || Array.isArray(dto) || typeof dto !== 'object') throw new BadRequestException('Datos no válidos');
  const errors = validateSync(plainToInstance(type, dto), { whitelist: true, forbidNonWhitelisted: true });
  if (errors.length) throw new BadRequestException('Revisa los campos de la operación: ' + errors.map((e) => e.property).join(', '));
}
