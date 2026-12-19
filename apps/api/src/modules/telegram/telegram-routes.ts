import { Prisma } from '@prisma/client';

/** Las rutas privadas son personales y no forman parte de la configuración de grupos. */
export const groupRoutes = (orgId: string) => ({ orgId, chatId: { lt: 0n }, privateUserId: null });

export async function disconnectOrganization(db: Prisma.TransactionClient, orgId: string) {
  await db.organization.update({ where: { id: orgId }, data: { telegramChatId: null } });
  await db.telegramPairingToken.deleteMany({ where: { orgId } });
  await db.telegramExpenseDraft.deleteMany({ where: { orgId } });
  await db.assistantRoute.deleteMany({ where: groupRoutes(orgId) });
  await resetConsent(db, orgId);
}

export async function resetConsent(db: Prisma.TransactionClient, orgId: string) {
  await db.assistantPreference.updateMany({
    where: { orgId }, data: { consentAt: null, consentScope: null },
  });
  await db.assistantBatch.updateMany({
    where: { orgId, state: 'REVIEW' },
    data: { state: 'REVIEW_CLOSED', screen: {}, version: { increment: 1 } },
  });
}
