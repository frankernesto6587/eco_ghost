# Guardar una operación para aprobarla después

Los administradores y propietarios pueden marcar **Guardar como pendiente** al crear un gasto, ingreso, transferencia o cambio de moneda en la web. La opción empieza desmarcada y vuelve a desmarcarse con **Guardar y crear otra**. Se mantienen las validaciones de una operación completa.

En **Aprobaciones → Mis envíos** el autor puede editar, retirar o aprobar la operación. También puede gestionarla desde **Por revisar**. Una edición conserva el estado pendiente. Retirar quita la operación de la bandeja y deja constancia en el historial. La aprobación aplica el último importe confirmado una sola vez.

Por ejemplo, para una compra prevista de 3.000 MN que terminó costando 2.750 MN, edita el pendiente, guarda los 2.750 MN y aprueba cuando confirmes la compra. El saldo solo disminuye entonces. Si la compra se cancela, retira el pendiente.

## Visibilidad y cierre

- Los demás revisores ven el pendiente con las reglas de visibilidad habituales de Eco. Solo el autor puede aprobarlo, incluso al seleccionar varias operaciones. Debe seguir siendo propietario o administrador.
- Si el autor deja la organización o pierde el permiso de aprobar, otro revisor puede rechazar con motivo para desbloquear el cierre. La operación nunca pasa a aprobada por esta vía.
- Un pendiente vivo figura en los contadores y en la previsión de la cuenta. Queda fuera de saldos reales, presupuestos y valoración FIFO. Como los demás pendientes, requiere resolución antes de cerrar su mes.
- El alta provisional, las modificaciones, los rechazos y los reenvíos no disparan anuncios al grupo de Telegram. Al aprobar se aplica la política habitual de avisos de la organización.
- Las deudas y sus pagos mantienen su flujo. Para un movimiento ya contabilizado existe [Enviar a revisión](correcciones-transacciones.md).

## Contrato y pruebas

`POST /transactions` acepta el booleano opcional `deferApproval`. Solo la creación manual web lo envía cuando se marca la casilla. El servidor decide el estado y comprueba la membresía dentro de la transacción. Las ediciones y otros canales no aceptan esta opción.

La migración `9e_manual_pending` añade `Transaction.manualPending` con valor inicial falso. El servidor marca ambos lados de los pares, comprueba la versión al decidir y quita la marca al aprobar. La auditoría registra el origen de la decisión. Las modificaciones y retiros de pendientes pasan por Aprobaciones, también al operar desde una cuenta de destino.

Las pruebas de integración están en `apps/api/src/modules/approvals/approvals.postgres.spec.ts` y requieren PostgreSQL temporal de pruebas. El recorrido de navegador se ejecuta con `node apps/web/scripts/check-pending.cjs` después de compilar la web, con Playwright y Chromium disponibles. Usa datos simulados.
