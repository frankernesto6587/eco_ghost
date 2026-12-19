---
name: ecoghost-financial-domain
description: Cambiar movimientos, deudas, valoraciones o Aprobaciones de Eco sin alterar las reglas de saldo. Usar al tocar reglas contables, revisión manual o concurrencia.
---

# Eco · financial-domain

Lee primero los archivos en apps/api/src/common, en particular approval-policy.ts, tx-filters.ts, org-refs.util.ts, period-lock.util.ts y debt-balance.util.ts. Los seis ApprovalKind están en packages/shared/src/types/index.ts.

- Usa centavos enteros y APP_TZ con dayKey y parseEntryDate. Para indicadores usa COUNTED, flowWhere o countedSql. Una operación vinculada se representa una vez con ENTRY_HEAD y sus dos piernas se modifican juntas.
- TransactionsService, DebtsService y ApprovalsService son las autoridades financieras. Los DTO HTTP no controlan source, aiAssisted, aiOperationId, telegramId, rol ni estado. El origen se construye en el servidor tras verificar la identidad.
- Toda propuesta asistida, incluidos documentos, se confirma en PENDING. Revisa decideStatus, recordSubmission y resubmitWith al cambiar políticas. Preserva aiAssisted en ambas piernas y en la deuda, y aiOperationId único en cabecera. Debt.status y Debt.approvalStatus tienen sentidos distintos. Un pendiente reserva capacidad de pago sin reducir saldo.
- Una aprobación explícita bloquea la entrada, comprueba versión, autorización vigente, referencias, período abierto y capacidad. Si existe otro revisor, el autor no puede aprobar su propuesta asistida. Para ajustes de movimientos contabilizados crea primero una extensión revisada del flujo de aprobación.
- Prueba doble pago, edición simultánea, cierre contable, permisos revocados, los tres roles de escritura, reenvío y regresión del canal clásico. Usa approvals.postgres.spec.ts y comprueba que la huella FIFO no cambie por pendientes.
