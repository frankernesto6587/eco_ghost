---
name: ecoghost-telegram
description: Mantener el webhook de Telegram, las rutas por grupo y tema, las conversaciones, la entrega privada y las revisiones de Eco.
---

# Eco · telegram

Empieza por docs/telegram.md y apps/api/src/modules/telegram. El transporte se comparte con assistant mediante TelegramTransportModule. Mantén libre de ciclos la ruta de notificaciones.

- Verifica el secreto del webhook y persiste en TelegramInbox antes de responder. Revisa parseTelegramUpdate para cada tipo y conserva el orden por actor. Usa leases, reintentos con límite y deduplicación por updateId. El mismo archivo en dos mensajes distintos puede ser intencional.
- Vincula en privado con código de un uso. Comprueba usuario, membresía, organización, grupo, tema, autor, versión y consentimiento. Revalida al enviar resultados y antes de toda escritura. Los botones deben caber en 64 bytes y caducar tras los cambios.
- El chat directo admite una organización activa por usuario, con chatId igual al telegramId y sin tema. Usa direct.controller.ts y telegram-addressing.ts. En grupos normales solo dirige al asistente menciones, comandos propios, respuestas al bot o formularios vigentes. En el modo dedicado verifica consentimiento y activación antes de descargar audio. Nunca difundir formularios ni pagos de deudas privadas en grupos.
- Respeta /clasico y los comandos históricos. Una respuesta a un formulario ajeno o una interpretación fallida nunca debe caer en el gasto tradicional. Prueba doble clic y cambio de cuenta, usuario y permisos durante el diálogo.
- Los resultados financieros de consulta y las alertas se envían a la identidad privada verificada. El aviso de grupo no contiene importes. Si Telegram rechaza el privado, indica cómo iniciar el chat. Los formularios de registro y revisión quedan en su tema autorizado.
- Edita la misma vista y recupera cambios de otros clientes con TelegramOutbox. Revisa las pruebas telegram*.spec.ts y assistant.postgres.spec.ts. Evita guardar cuerpos, URLs con token, documentos, audios o claves en registros.
