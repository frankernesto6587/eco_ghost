# Correcciones de movimientos aprobados en la web

En **Transacciones → Editar**, los propietarios y administradores pueden elegir **Guardar cambios** para la edición directa habitual o **Enviar a revisión → Enviar propuesta** para pedir una aprobación manual.

Por ejemplo, si un gasto de 3.000 MN debería ser de 3.500 MN, Eco sigue contando 3.000 MN mientras se revisa. Al aprobar la corrección, el gasto pasa a 3.500 MN y el saldo disminuye en 500 MN. Rechazar o retirar la propuesta conserva los 3.000 MN.

## Revisión

- **Aprobaciones → Por revisar** muestra el original y la propuesta, con una fila por campo modificado. Las correcciones se deciden individualmente. Al rechazar se indica el motivo.
- **Mis envíos** permite al autor retirar la propuesta. Para sustituirla, retírala y prepara otra desde el movimiento actualizado. Solo puede existir una pendiente por movimiento.
- Si hay otro propietario o administrador, esa persona debe aprobar la propuesta. El único revisor de una organización puede aprobar manualmente su propia propuesta. Enviar nunca la aprueba.
- Si se edita o borra el movimiento durante la revisión, la propuesta queda desactualizada. Puede retirarse o rechazarse. La aprobación también comprueba los períodos original y nuevo, cuentas, monedas, categoría, deuda y capacidad de pago. Una propuesta pendiente no impide cerrar el período.
- Se conserva el identificador del movimiento y, si corresponde, el de ambas partes del traspaso o cambio. La aprobación actualiza las dos partes juntas. Los pagos se vuelven a comprobar contra la deuda y los demás pagos. Una corrección pendiente no reserva nuevos importes.

## Implementación y despliegue

La migración aditiva `9d_transaction_corrections` crea una tabla de propuestas, con un índice único parcial por movimiento pendiente. No transforma saldos ni movimientos anteriores. La API requiere la migración antes de usar la nueva web.

El contrato añade `includeCorrections=true` a las lecturas web de `/approvals`, `/approvals/counts` y `/dashboard/overview`. Los clientes anteriores y Telegram conservan sus bandejas. Android queda pendiente de incorporar la comparación y sus controles antes de activar este parámetro.

| Acción | POST relativo a la API | Datos |
| --- | --- | --- |
| Proponer | `/approvals/:transactionId/corrections` | Versión del movimiento y `edits` |
| Aprobar | `/approvals/corrections/:id/approve` | Versión de la propuesta |
| Rechazar | `/approvals/corrections/:id/reject` | Versión de la propuesta y `reason` |
| Retirar | `/approvals/corrections/:id/withdraw` | Versión de la propuesta |

`edits` admite fecha contable YYYY-MM-DD, descripción, importe en centavos, notas, categoría, cuenta, cuenta de destino e importe recibido en cambios. El servidor prepara la comparación con las entidades reales. La versión, el tipo, el origen, la identidad de la deuda y los datos de aprobación quedan fuera de la edición. El día se calcula en `APP_TZ` y una corrección que conserva el día mantiene la hora original.

La decisión y la actualización se confirman en una sola transacción PostgreSQL. `ApprovalsService` comprueba el rol vigente, reclama la versión pendiente, bloquea el movimiento, revalida los datos congelados y escribe la auditoría. Solo `APPROVE_CORRECTION` registra un cambio contable con los valores anterior y posterior. La procedencia de IA permanece en el original y su sincronización usa la cola existente.

## Verificación

Las pruebas de `approvals.postgres.spec.ts` requieren PostgreSQL local desechable con las migraciones aplicadas y `ECO_TEST_DATABASE_URL`. Incluyen peticiones Fastify con identidad simulada y membresías reales de prueba. `corrections.spec.ts` verifica el contrato y `transactions.service.spec.ts` la proyección sin escrituras. Para la interfaz, compilar la web y ejecutar `apps/web/scripts/check-corrections.cjs` con Playwright y Chromium disponibles. Usa respuestas locales simuladas y genera capturas temporales.
