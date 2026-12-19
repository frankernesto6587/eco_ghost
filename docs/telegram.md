# Telegram en Eco

## Vincular una cuenta

1. Abre **Ajustes → Vincular Telegram** en Eco. Genera un código personal y envíalo al bot en su chat privado. También puedes usar el enlace directo si la web conoce el nombre del bot. El código de 32 caracteres sirve una vez y caduca en diez minutos. Si lo pegas solo en un grupo por error, Eco lo invalida cuando recibe el mensaje. Genera otro.
2. En **Ajustes → Asistente de Telegram**, el propietario habilita el asistente y define proveedores, usuarios y límites. Requiere que el servidor esté preparado.
3. En **Mis preferencias y privacidad**, revisa los destinos y el tratamiento de los datos, marca tu consentimiento y pulsa **Guardar preferencias**. Cada miembro debe tener permiso de escritura y su propia cuenta vinculada.

## Chat directo

**Si ya vinculaste Telegram, conserva ese vínculo.** El vínculo identifica tu usuario en Eco. El chat directo elige la organización en la que se atenderán tus mensajes privados. Enviar `/start` sin código consulta el estado del chat. Si Eco indica que no pudo comprobar la vinculación, pulsa **Reintentar** antes de generar un código.

Pulsa **Activar chat directo** en tus preferencias. Puedes escribir o enviar notas de voz en la conversación privada con el bot sin conectarlo a ningún grupo. Usa el chat principal sin temas privados. Prueba con «¿Cuánto gasté este mes?» o «700 agua». La primera consulta el libro vigente. La segunda abre un borrador. El resultado de la consulta incluye el nombre de la organización. Para continuar, responde al último informe activo del chat directo o al formulario correspondiente. Si respondes a un informe antiguo o recibido desde otra conversación, Eco te pedirá un mensaje nuevo.

Solo puedes tener una organización activa en el chat privado. Para cambiarla, desactiva el chat en la primera y actívalo en la segunda. Desactivarlo cancela los formularios privados abiertos, elimina su contexto de consultas y sus alertas vinculadas. Las solicitudes ya enviadas siguen en Aprobaciones, visibles para los usuarios autorizados de Eco. Los pagos posteriores de una deuda creada por chat directo tampoco se anuncian en el grupo.

## Consultar un PDF por privado

Adjunta un comprobante PDF al chat directo. Eco permite hasta 4 MB y 20 páginas, con un máximo de 4 páginas escaneadas. Puedes escribir la pregunta en el pie o mandar un audio después. La lectura local del archivo es independiente de `/importar`, que prepara borradores. Con retención cero, usa el pie del archivo. Con retención activa dispones de hasta 15 minutos. Usa `/olvidar` para borrar el contexto antes. Si envías varios archivos, responde al que quieres consultar.

| Ejemplo | Qué puedes revisar |
| --- | --- |
| ¿Cuánto costó cada cabilla? | Cantidad, precio por unidad y subtotal cuando se pueden comprobar |
| ¿Cuadra con 90700 MN? | Total, página y diferencia frente a ese importe |
| Es para la descripción del gasto de 90.700 pendiente de aprobación | Coincidencia única por importe y moneda, sugerencia de descripción y notas |

Si eres revisor de la solicitud, pulsa **Preparar en la web** y abre **Aprobaciones → Corregir y aprobar** mientras la sugerencia esté vigente. Elige qué datos copiar. Se conservan las notas anteriores y puedes deshacer el cambio. Comprueba siempre la lectura contra el original. El gasto permanece pendiente hasta la aprobación manual. Si hay dos coincidencias, Eco no selecciona una por su cuenta.

## Grupos y temas opcionales

1. El propietario vinculado debe ser administrador del grupo. Añade el bot al grupo y permite que compruebe los administradores. En **Organización → Telegram**, genera un comando de conexión y envíalo en el grupo o tema deseado. El comando incluye un código de un solo uso, asociado a ese propietario y a esa organización. Caduca en diez minutos.
2. El primer grupo queda como destino principal de los avisos tradicionales. Para autorizar otro tema o grupo, genera un comando nuevo. Un grupo no puede pertenecer a dos organizaciones. Los cambios de rutas invalidan el consentimiento anterior de IA.
3. En **Ajustes → Asistente de Telegram → Grupos y temas autorizados** el propietario elige el modo de cada destino. Cambiarlo obliga a renovar el consentimiento. Se ignoran remitentes anónimos y otros bots.

| Modo | Qué recibe el asistente |
| --- | --- |
| Normal, predeterminado | Menciones al bot, comandos como `/ia`, respuestas al bot y respuestas a formularios válidos. Los demás audios y conversaciones quedan fuera de la interpretación |
| Dedicado | Textos y audios entregados por Telegram de usuarios autorizados con consentimiento vigente. Un mensaje como `700 agua` sigue el flujo de borrador y aprobación |

En ambos modos de grupo los documentos requieren `/importar`. Para que el bot reciba los mensajes ordinarios del grupo, comprueba sus permisos y el [modo de privacidad de Telegram](https://core.telegram.org/bots/faq#what-messages-will-my-bot-get). El modo dedicado de Eco no cambia los permisos de Telegram.

Los formularios, los gastos anotados en el grupo y los avisos tradicionales son visibles para todos los participantes del grupo. Evita temas con personas que no deban verlos. Las consultas detalladas y los informes se entregan en el chat privado del solicitante. Si Telegram bloquea el envío privado, abre ese chat y pulsa **Iniciar**. El grupo recibe un aviso genérico.

Usa `/desconectar` como propietario y administrador del grupo. En el grupo principal libera las rutas de grupo, igual que la opción de desconexión de Organización. Los chats directos conservan su configuración y requieren renovar el consentimiento al cambiar los destinos de grupo. En un grupo adicional libera el tema actual. Puedes revocar un tema concreto en los ajustes del asistente. Cuando Telegram avisa de que expulsaron al bot se retiran los accesos correspondientes. Al retirar una ruta se eliminan sus alertas programadas.

## Atajos tradicionales

| Mensaje | Resultado |
| --- | --- |
| `/balance` | Saldos y pendientes visibles según tu rol, por privado |
| `/resumen` | Flujo del mes de Eco y pendientes separados, por privado |
| `/deudas` | Por cobrar y pagar de deudas aprobadas, por privado |
| `/cuenta` | Selector de cuenta de gastos para propietarios y administradores |
| `/clasico 700 agua` | Formulario del gasto tradicional de 700 unidades en la cuenta predeterminada |

El atajo tradicional `700 agua` sigue disponible en el modo normal como mensaje nuevo sin mención. En cualquier grupo autorizado puedes solicitar el flujo tradicional con `/clasico 700 agua`. El modo de privacidad de Telegram puede impedir la llegada de mensajes corrientes en grupos. Emplea comandos o responde al bot. Para recibir audios sueltos y otros mensajes ordinarios hace falta que Telegram los entregue al bot con los permisos y la configuración de privacidad correspondientes.

El formulario clásico dura quince minutos. Las categorías y subcategorías aparecen ordenadas por frecuencia de gastos aprobados. La selección final crea el gasto con `TransactionsService.create` y la política tradicional del usuario. Los botones están firmados y vinculados al formulario, usuario, organización, chat, tema y versión. Solo se intenta retirar comandos de vinculación consumidos y códigos personales expuestos. No hay borrado indiscriminado de audios ni conversaciones.

## Continuar una consulta

Puedes hablar o escribir en el mismo chat o tema y continuar el informe sin guardarlo. Por ejemplo, el 19 de diciembre en la zona horaria de Eco podrías tener esta conversación.

| Mensaje | Qué calcula Eco |
| --- | --- |
| Gastos del mes pasado convertidos a USD | Noviembre completo, con la tasa de cada día |
| ¿Y este, por cuánto voy? | Del 1 al 19 de diciembre en USD, con los mismos filtros |
| O sea, los gastos de este mes en curso. Estamos en diciembre ya. | El mismo acumulado de diciembre, aunque el dictado incluya pausas |
| Lo mismo en pesos | Los mismos gastos convertidos a MN |
| Retoma el informe anterior | Vuelve a calcular el informe previo en USD |

Eco mantiene hasta tres informes recientes. Cada uno caduca a los 15 minutos. Puedes borrar el contexto temporal con `/olvidar`. Cuando una fecha contradice otra, Eco pide aclararla. Para ver solo los pagos hechos en una moneda, di «solo en MN». Para ver un equivalente, pide «convertidos a MN».

También puedes pedir «Gastos de este año» y continuar por voz con «Ese mismo informe, pero con todo convertido a dólares, incluyendo lo que gasté en moneda nacional con el cambio de cada día». Eco conserva el período y los filtros. Indica una sola moneda de destino y aclara si deseas limitar los gastos a una moneda de origen.

## Consultas guardadas

Prueba «¿Cuánto gasté el mes pasado en total en dólares incluyendo lo que pagué en MN con las tasas de cambio?». Eco usa las tasas de cada día. Muestra el total de la organización, los originales y la cobertura. Para limitarlo al autor di «mis gastos registrados por mí». «Gastos en USD» cuenta solo gastos directos en esa moneda. Si faltan valoraciones verás los datos disponibles y las fechas afectadas.

| Acción | Mensaje |
| --- | --- |
| Ver qué puede consultar Eco | `/herramientas` |
| Guardar el último informe compatible dentro de quince minutos | `/guardar mensual` |
| Recalcularlo por nombre | `/consulta mensual` o «repite mi consulta mensual» |
| Ver los atajos personales del chat o tema | `/memoria` |
| Eliminar un atajo | `/olvidar mensual` |
| Borrar solo el contexto temporal | `/olvidar` |

Envía el comando de guardado justo después del informe. Usa un nombre corto sin espacios. En grupos sigue siendo visible lo que escribas, incluido ese nombre. Los resultados y la lista se entregan por privado. Puedes guardar hasta 16 consultas por destino. Eliminar el destino o la membresía también elimina los atajos asociados.

Cuando repitas una pregunta guardada que Eco reconozca, volverá a calcular el informe sin solicitar otra interpretación. El audio requiere transcripción. «El mes pasado» avanza con el calendario de Eco y un intervalo de fechas concreto queda fijo. Un filtro eliminado requiere revisar la consulta. Para cambiar un atajo, elimínalo y guarda el nuevo informe.

## Revisar propuestas interpretadas por IA

**Enviar a Aprobaciones siempre deja la propuesta pendiente.** Solo una aprobación manual válida contabiliza el movimiento. Los formularios de revisión del grupo se limitan a las solicitudes de IA originadas en ese mismo tema. Para revisar el resto usa la web o Android.

- `/revisar` abre la lista de pendientes para propietarios y administradores. Usa **Ver** para revisar una solicitud, aprobarla, corregirla antes de aprobar, rechazarla o pedir una corrección. El autor de una propuesta de IA necesita otro revisor si existe otro propietario o administrador.
- Para aprobar varias, selecciona hasta ocho, revisa el conjunto y pulsa el botón que confirma la cantidad. Cada entrada se comprueba por separado mediante `ApprovalsService.batchApprove`. El resultado identifica las entradas aprobadas y las que requieren atención.
- `/mias` muestra tus pendientes y rechazadas. Puedes editar y reenviar a revisión, reenviar una rechazada sin cambios o retirar una solicitud. Editar o reenviar conserva la exigencia de aprobación manual.
- Para rechazar o solicitar correcciones responde al mensaje de revisión con un motivo de 3 a 1000 caracteres. Después confirma con el botón correspondiente.
- Para corregir usa **Responder** en Telegram y envía una línea por campo. Las correcciones de solicitudes ya enviadas se interpretan de forma determinista. Revisa la vista previa y confirma. Los campos disponibles dependen del tipo de operación.

```text
importe 125,50
cuenta Caja
categoría Servicios / Agua
fecha 2026-05-30
concepto Agua de mayo
nota Factura revisada
```

En transferencias o cambios también puedes indicar `destino`. En cambios se admite `recibes`. Los nombres deben identificar una opción real única. La corrección por texto mantiene la moneda de cada cuenta. Para otros cambios utiliza los editores de la web o Android.

Cada vista de revisión expira según el período de conversaciones configurado. La vista usa un registro `AssistantBatch` de estado `REVIEW` y una pantalla cifrada. Las acciones comprueban versión del formulario, versión de la solicitud, autoría, consentimiento, rol y ruta. Los cambios externos actualizan la vista mediante el outbox de Aprobaciones.

## Alertas privadas

En la web, abre **Ajustes → Asistente de Telegram → Alertas e informes privados**. Selecciona el chat directo activo o un tema autorizado, adapta un ejemplo y guarda la instrucción. El destino determina el permiso. La entrega se dirige a la cuenta individual vinculada y a sus notificaciones de Eco.

Desde un tema autorizado prueba estas instrucciones con los nombres de tu organización.

```text
/alerta Avísame cuando mis gastos de ocio superen 50000 MN
/alerta Avísame cuando el saldo de Caja baje de 100 MN
/alerta Avísame si consumo el 80% del presupuesto
/alerta Recuérdame cobrarle a Carlos el viernes
/alerta Cada domingo a las 18:00 envíame un resumen de mis gastos
/alerta Cada mes el día 1 envíame un resumen de ingresos
/alerta Avísame de vencimientos de deudas
/alerta Avísame de solicitudes sin aprobar
/alerta Avísame de diferencias de conciliación
/alerta Avísame de anomalías y posibles duplicados
```

Usa `/alertas` para consultar el código corto de cada alerta del tema. Gestiona una con `/alertas pausar CODIGO`, `/alertas reanudar CODIGO`, `/alertas editar CODIGO nueva instrucción` o `/alertas eliminar CODIGO`. La edición activa la nueva programación. Las mismas operaciones se pueden hacer en la web. Los informes personalizados usan las consultas de solo lectura de Eco sin heredar filtros de otra conversación.

- Los topes de gasto son mensuales, por moneda y, opcionalmente, categoría. «Mis gastos» filtra por autor. Las comprobaciones de topes y saldos son horarias por defecto. Las de presupuesto, vencimientos y demás condiciones son diarias si no indicas otro horario.
- La hora predeterminada de informes y recordatorios es las 08:00 en `APP_TZ`. Los resúmenes diarios sin período explícito usan ayer, los semanales los últimos siete días y los mensuales el mes anterior. Los vencimientos incluyen deudas abiertas vencidas o con vencimiento en los próximos siete días.
- Los topes repetidos sin cambio de condición se silencian. Se admiten hasta veinte alertas activas o pausadas por usuario y organización y hasta doce entregas privadas diarias por organización y destinatario. Los avisos adicionales quedan en Eco.
- Cada vencimiento se reserva una vez y genera la notificación web antes de enviar a Telegram. Un error de red con resultado incierto puede dejar el aviso solo en Eco. Esta decisión evita repetir un mensaje posiblemente entregado. Sin autorización o consentimiento, la comprobación pausa la alerta.
- La programación solo acepta instrucciones que reconozcan los analizadores de Eco. Si un nombre es ambiguo o falta la divisa de un tope, vuelve a escribir la instrucción con datos explícitos. Las alertas y los informes no aprueban operaciones.

## Operación técnica

La API requiere las migraciones de Prisma incluidas `10_claves_organizacion`, `9b_consultas_guardadas` y `9c_document_context`. Consulta la [configuración de OpenAI por organización](asistente-financiero.md#configurar-openai-por-organización). Al adoptar la política de chat directo, cada participante debe renovar su consentimiento una vez. Configura los secretos solo en el servidor.

| Variable | Uso |
| --- | --- |
| `TELEGRAM_BOT_TOKEN` | Acceso al bot existente |
| `TELEGRAM_WEBHOOK_SECRET` | Autenticación del webhook y firma de los botones clásicos y de revisión |
| `TELEGRAM_DATA_KEY` | Clave aleatoria de al menos 32 bytes para datos cifrados. Es obligatoria para activar IA |
| `TELEGRAM_BOT_USERNAME` | Nombre del bot sin arroba para reconocer menciones y comandos con destinatario |
| `VITE_TELEGRAM_BOT_USERNAME` | Nombre público para abrir el enlace privado desde la web |
| `APP_TZ` | Zona horaria de Eco, predeterminada `America/Havana` |

El webhook en `/api/v1/telegram/webhook` rechaza solicitudes sin secreto válido. El script `apps/api/scripts/telegram-webhook.mjs` permite consultar la configuración con `info` y configurarla con `set` y el origen HTTPS de la API. Sus actualizaciones esperadas son `message`, `callback_query` y `my_chat_member`. Evita exponer el token en comandos, registros y URLs de documentación.

La cola de entrada guarda un sobre cifrado y deduplica por `update_id`. El bot clásico puede derivar una clave para la cola a partir del secreto del webhook mientras se configura la clave de datos. No cambies secretos con trabajos pendientes sin prever cómo recuperar los datos previos. Con una clave nueva no se pueden abrir sobres y definiciones cifrados con la anterior.

- Cuatro trabajos concurrentes por proceso. Un mismo usuario en el mismo chat y tema conserva su orden. PostgreSQL coordina las reclamaciones y recupera trabajos abandonados mediante un arrendamiento renovable de 90 segundos.
- El trabajador admite hasta cinco intentos y respeta las esperas de Telegram. Borra la carga al finalizar o agotar los intentos. Conserva el estado y el identificador siete días. Un error terminal requiere revisar el estado del formulario o de Aprobaciones antes de repetir la entrada.
- Los adjuntos se descargan desde Telegram sin seguir redirecciones y con límite de bytes tanto anunciado como real. Los errores no registran URLs con credenciales. La expiración de datos locales no elimina copias que ya se encuentren en Telegram.
- `TelegramTransportModule` concentra cliente y notificaciones. El bot clásico depende de los servicios financieros. Estos solo necesitan el transporte y sus notificaciones.
- `assistant/alerts` usa Nest Schedule y PostgreSQL. Las definiciones quedan cifradas en `AssistantAlert`. `AssistantAlertDelivery` impone unicidad por alerta e instante programado. El contenido entregado en Eco se guarda como una notificación personal convencional.

## Pruebas reproducibles

Desde `apps/api` ejecuta `pnpm exec jest --runInBand src/modules/telegram`. Para incluir las pruebas de integración configura antes `ECO_TEST_DATABASE_URL` con una base PostgreSQL local y efímera cuyo nombre incluya `test` o `prueba`, migraciones aplicadas y permiso para crear un esquema temporal. La prueba del buzón usa su propia tabla aislada. Las pruebas crean organizaciones de prueba independientes y simulan el transporte externo. No envían mensajes a usuarios reales.

Verifica por separado con cuentas de prueba autorizadas la entrega del proveedor, el chat privado tras pulsar Iniciar, los permisos del grupo y la recepción de mensajes con la configuración real de privacidad de Telegram.

## Conversaciones y permisos en la web

- Usa `/ia 3000 gym` para iniciar un borrador asistido. En un grupo normal, dirige también las órdenes y los lotes al bot. En el chat directo y en un tema dedicado puedes escribirlos sin prefijo. Si el grupo usa temas, una referencia automática a la creación del tema no cuenta como respuesta a un formulario.
- Una petición como «Registra 800 comida. ¿Cuánto gasté este mes?» se separa en dos. El importe nuevo sigue como borrador y la consulta privada utiliza el libro vigente. El mensaje del grupo no incluye el informe. Compara siempre importes y monedas con el audio original antes de enviar.
- Puedes dejar la instrucción para el final, por ejemplo «Me faltan 350 pesos. Creo que pagué un almuerzo. Anótalo en comida». Si el motivo es dudoso, edítalo o pulsa **Confirmar concepto**. Luego revisa la cuenta y el importe. Solo **Confirmar envío** crea la solicitud pendiente. Para que afecte al saldo hace falta aprobarla manualmente.
- El modelo configurado recibe el mensaje libre completo, incluidas las preguntas. La voz añade el coste de transcripción. Para consultar sin interpretación usa `/balance`, `/resumen` o `/deudas`. Envía las alertas y los recordatorios por separado.
- Si una corrección no indica la operación, elige el lote, selecciona la fila y revisa la propuesta. Volver desde la cancelación conserva esa decisión pendiente. Una caída al actualizar la vista previa recupera la propuesta guardada sin reinterpretar el mensaje.
- Los mensajes recibidos antes del consentimiento vigente no autorizan una transcripción. Una baja o pérdida de permiso de escritura revoca el acceso del miembro. Si era el último usuario de una lista restringida, la integración se desactiva para evitar que una lista vacía abra el acceso general. Las alertas sin datos suficientes para verificar la membresía y el rol se ocultan.
- En el navegador, una renovación de sesión conserva el destino original. Cambiar de organización, usuario o rol invalida respuestas anteriores. Una pérdida de acceso oculta los avisos y cierra los formularios de revisión. Guardar una solicitud rechazada sin cambios no la reenvía. Para ello existe la acción explícita **Reenviar igual**.
