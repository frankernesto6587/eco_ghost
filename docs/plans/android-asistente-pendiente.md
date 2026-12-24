# Android y el asistente de Eco

## Pausa del 19 de diciembre de 2026

Frank decidió concentrar el trabajo en la web para PC y navegador móvil. La app Android queda en pausa hasta que indique retomarla. Mantener el trabajo local que ya existía y consultar esta nota al reanudar. No se publicó un APK ni se actualizó el servidor de prueba.

## Punto de partida

El cliente nativo ya tenía Aprobaciones con revisión individual y por selección, solicitudes propias, identificación del origen asistido, correcciones, versiones y controles ante dobles pulsaciones. Antes de la pausa se comprobaron 73 pruebas de JVM, entre ellas 24 de Compose con Robolectric, y se verificó la firma del APK local de prueba. También se revisaron capturas en claro y oscuro a 400 × 880 dp. Estos resultados corresponden al código local previo a la pausa. No hubo pruebas en un dispositivo ni contra un bot real.

## Pendientes al reanudar

Incorporar [pendientes manuales](../pendientes-manuales.md) en altas de transacciones de propietarios y administradores. Respetar la autoría, la versión y los campos `manualPending`, `canApprove` y `canDismiss`. Desactivar las acciones directas y masivas de edición, borrado y restauración para esos pendientes. Las deudas y sus pagos quedan fuera.

1. Comparar los contratos vigentes de la API con `Api.kt`, `ApprovalsRepository.kt` y `ApprovalsScreen.kt`. Probar que un cambio de sesión, organización o rol impida reintentar envíos con otra identidad y quite de pantalla los avisos y formularios anteriores. Marcar leídos solo los identificadores visibles.
2. Revisar la paridad de Aprobaciones con la web. Probar cambios simultáneos entre Telegram y ambos clientes, solicitudes desactualizadas, doble toque, motivos de rechazo, corrección sin cambios, lotes parciales, transferencias, cambios de divisa, préstamos y pagos. Verificar que todo envío de IA permanece pendiente hasta la aprobación manual.
3. Incorporar los ajustes que se administran desde la web. Incluir vinculación, modos normal y dedicado por tema, consentimiento vigente, chat directo personal para una sola organización incluso sin grupos, modelos y límites para propietarios, preferencias, alias, alertas privadas, informes, métricas y propuestas de mejora. Reutilizar contratos y permisos del servidor. Nunca almacenar claves de proveedores en el cliente.
4. Verificar reanudación sin conexión, notificaciones privadas con la sesión vigente y navegación al detalle. Comprobar que los lectores y usuarios retirados no conservan información de la organización.
5. Validar en un Android físico o emulador con datos ficticios. Cubrir pantalla pequeña, teclado, texto grande, accesibilidad, temas y recuperación tras cierre del proceso. Repetir las pruebas y la verificación de firma solo cuando se retome el cliente nativo.
6. Revisar el resultado con Frank antes de cualquier publicación. Producción requiere su permiso para ese push y el flujo CI/CD del proyecto.

Las referencias funcionales son [la guía del asistente](../asistente-financiero.md), [Telegram](../telegram.md) y [la conciliación](../inspeccion-financiera.md). Mientras dure la pausa, se prueba el uso desde el celular mediante la web adaptable.
