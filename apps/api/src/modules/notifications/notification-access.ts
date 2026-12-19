import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { authorizedTelegramRoute } from '../../common/approval-policy';
import { PrismaService } from '../../prisma/prisma.service';
import { Configuration, ready } from '../assistant/configuration';

/** Una misma condición para listar, contar y marcar avisos de la tabla con alias n.
 * El enlace entre un aviso y su entrega vive en metadata. Se comprueba en la
 * consulta final, antes de paginar, incluso si se revocó el acceso durante la lectura.
 */
export async function notificationAccess(db: PrismaService, orgId: string, userId: string): Promise<Prisma.Sql> {
  const scope = await currentScope(db, orgId, userId);
  const privateAlerts = !scope ? Prisma.sql`FALSE` : Prisma.sql`
    m.id = n.metadata->>'membershipId' AND m.role <> 'VIEWER'
    AND (n.metadata->>'role' = 'ACCOUNTANT'
      OR (m.role IN ('OWNER', 'ADMIN') AND n.metadata->>'role' IN ('OWNER', 'ADMIN')))
    AND EXISTS (
      SELECT 1 FROM assistant_alert_deliveries d
      JOIN assistant_alerts a ON a.id = d."alertId"
      JOIN assistant_routes r ON r.id = a."routeId" AND r."orgId" = a."orgId"
      JOIN users u ON u.id = a."userId" AND u."telegramId" = a."telegramId"
      JOIN assistant_settings s ON s."orgId" = a."orgId" AND s.enabled
      JOIN assistant_preferences p ON p."orgId" = a."orgId" AND p."userId" = a."userId"
      WHERE d.id = n.metadata->>'deliveryId' AND a.id = n.metadata->>'alertId'
        AND r.id = n.metadata->>'routeId' AND a."orgId" = n."orgId" AND a."userId" = n."userId"
        AND ${authorizedTelegramRoute(Prisma.sql`u."telegramId"`)}
        AND (cardinality(s."allowedUsers") = 0 OR n."userId" = ANY(s."allowedUsers"))
        AND s."updatedAt" = ${scope.updatedAt}
        AND p."consentAt" IS NOT NULL AND p."consentScope" = ${scope.version}
    )`;
  return Prisma.sql`n."orgId" = ${orgId} AND n."userId" = ${userId} AND EXISTS (
    SELECT 1 FROM org_members m WHERE m."orgId" = n."orgId" AND m."userId" = n."userId"
      AND (n.type <> 'ASSISTANT_ALERT' OR (${privateAlerts}))
  )`;
}

async function currentScope(db: PrismaService, orgId: string, userId: string) {
  if (!ready()) return;
  const settings = await db.assistantSettings.findFirst({
    where: { orgId, enabled: true, org: { assistantAlerts: { some: { userId } } } },
  });
  if (!settings) return;
  try {
    return { updatedAt: settings.updatedAt, version: await new Configuration(db).consentScope(orgId, settings) };
  } catch (error) {
    // Si el catálogo se rompe, se mantienen disponibles los avisos tradicionales.
    if (!(error instanceof BadRequestException || error instanceof SyntaxError || error instanceof TypeError)) throw error;
  }
}

export async function unreadNotifications(db: PrismaService, orgId: string, userId: string) {
  const allowed = await notificationAccess(db, orgId, userId);
  const [row] = await db.$queryRaw<{ total: number }[]>`
    SELECT count(*)::int AS total FROM notifications n WHERE NOT n."isRead" AND ${allowed}`;
  return row.total;
}
