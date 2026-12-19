# Asistente financiero de Eco

## Estado y configuración

El trabajo actual se concentra en la web de escritorio y el navegador móvil. Android está [en pausa con una lista de pendientes](plans/android-asistente-pendiente.md).

El asistente es un módulo del bot existente. Está apagado por defecto. No hay claves de proveedores en el código ni se necesitan credenciales reales para las pruebas automatizadas. Activar el asistente requiere una configuración de servidor, una organización habilitada, un miembro vinculado con permiso de escritura, consentimiento vigente y un destino autorizado. El chat directo funciona sin grupo. La [evaluación de Codex personal](plans/codex-personal-telegram.md) describe una opción de integración aún sin activar.

La [guía de Telegram](telegram.md) explica cómo vincular un usuario, conectar un grupo, autorizar temas, revisar solicitudes y programar informes. Las [consultas privadas](../apps/api/src/modules/assistant/queries/README.md) y la [inspección financiera](inspeccion-financiera.md) detallan los informes disponibles y los límites de cálculo.

El operador configura estos valores en el servidor.

| Variable | Función |
| --- | --- |
| TELEGRAM_BOT_TOKEN, TELEGRAM_BOT_USERNAME, TELEGRAM_WEBHOOK_SECRET | Bot actual y autenticación del webhook |
| TELEGRAM_DATA_KEY | Secreto aleatorio de al menos 32 bytes para sobres cifrados y firmas. Conservar fuera de la base de datos |
| ASSISTANT_CREDENTIAL_KEY | Clave maestra de cifrado de credenciales, independiente de Telegram. Exactamente 32 bytes aleatorios en base64 estándar con relleno. Conservar en el gestor de secretos |
| ASSISTANT_ENABLED | Debe valer true para activar la IA |
| ASSISTANT_MODELS | Catálogo JSON de adaptadores compatibles con transcripción o chat estructurado |
| ASSISTANT_*_KEY | Secreto de otros proveedores del operador. El nombre de la clave maestra está reservado |
| APP_TZ | Calendario financiero. El valor predeterminado es America/Havana |

Ejemplo ilustrativo de catálogo con servicios locales compatibles. Los identificadores, rutas y tarifas deben corresponder a servicios realmente disponibles. El repositorio no inicia servidores de modelos.

```json
[
  {"id":"voz-local","stage":"speech","model":"voz-es","url":"http://127.0.0.1:8080/v1/audio/transcriptions","secondMicros":0,"timeoutMs":30000,"retries":1},
  {"id":"texto-local","stage":"interpret","model":"texto-es","url":"http://127.0.0.1:8081/v1/chat/completions","inputMicros":0,"outputMicros":0,"timeoutMs":30000,"retries":1}
]
```

En contenedores, la dirección de loopback pertenece al propio contenedor. Para un servicio remoto usa HTTPS y un secreto como `"key":"ASSISTANT_VOZ_KEY"`. El catálogo solo puede editarse en el servidor. Se rechazan redirecciones y credenciales en URL. Evalúa elegibilidad, tratamiento de datos, precisión del español y costes reales antes de habilitar un servicio. Un cambio de destinos de grupo, modo, modelos o retención invalida la aceptación anterior. Activar el chat directo propio no afecta al resto de miembros. Renueva el consentimiento tras cualquier cambio de destino. Los proveedores alternativos deben seleccionarse expresamente.

El propietario elige modelos, respaldo, usuarios, límites diarios, presupuesto, caducidad y retención en Ajustes. El presupuesto se mide en millonésimas de USD. `secondMicros` se factura por segundo con mínimo opcional `minimumSeconds`. `inputMicros` y `outputMicros` son el precio de un millón de tokens en esas unidades. Cada intento reserva consumo antes de llamar, bajo bloqueo de la configuración. Si hay métricas se ajusta la reserva. Si se desconoce el consumo se mantiene el importe reservado. Un presupuesto de cero admite modelos con precio configurado cero. El presupuesto es una estimación de Eco. Fija también límites de facturación en el proveedor.

## Configurar OpenAI por organización

1. Comprueba el saldo en [Credit grants](https://platform.openai.com/settings/organization/billing/credit-grants). El [beneficio de API de ChatGPT](https://developers.openai.com/api/docs/guides/chatgpt-api-credits) se comparte entre proyectos de la organización de OpenAI vinculada. El primer abono puede ser proporcional. El saldo promocional caduca al cerrar el ciclo y, al agotarse, pueden empezar a consumirse créditos comprados. El beneficio excluye el uso de Codex con clave de API.
2. Crea un proyecto exclusivo en [OpenAI Platform](https://platform.openai.com/settings/organization/projects). En **Members → + Service account** crea una cuenta de servicio. Guarda la clave en tu gestor de contraseñas. En **API Keys** limita sus permisos a las dos solicitudes indicadas abajo. En **Limits** configura el gasto mensual y activa **Enforce a hard limit**. Para la primera prueba recomendamos 2 USD o menos según tu saldo. Desactiva la recarga automática si no deseas comprar crédito. Puede haber un pequeño exceso mientras se aplica el límite. Consulta la [guía de proyectos](https://help.openai.com/en/articles/9186755-managing-projects-in-the-api-platform).
3. Como propietario de la organización de Eco, abre **Ajustes → Asistente de Telegram → Clave de OpenAI**. Verifica el nombre de la organización y guarda la clave por HTTPS. El guardado valida el formato y cifra el secreto sin llamar a OpenAI. La primera petición real comprobará el acceso al proveedor.
4. En **Ajustes de la organización** elige los modelos, revisa el presupuesto y limita los usuarios autorizados a tu propia cuenta para una prueba individual. Una lista vacía habilita a todos los miembros con permiso de escritura. Guarda los ajustes y el consentimiento personal. Activa el chat directo si lo deseas. El flujo funciona sin una sesión de Codex.

La transcripción usa [gpt-transcribe](https://developers.openai.com/api/docs/models/gpt-transcribe) en `POST /v1/audio/transcriptions`. La interpretación usa [gpt-6-luna](https://developers.openai.com/api/docs/models/gpt-6-luna) en `POST /v1/chat/completions` con esquema estricto y `store: false`. La integración de OpenAI de esta versión cubre voz y texto. Los documentos siguen sus propios adaptadores. Eco estima el coste por mes natural. Desconoce el saldo y la fecha de renovación de OpenAI.

### Operación y rotación

- Antes de habilitar esta función, aprovisiona `ASSISTANT_CREDENTIAL_KEY` en el servidor con el mismo valor en todas las instancias. Sin ella se bloquean las altas y sustituciones. Aún es posible quitar una clave. No cambies la clave maestra sin migrar los datos cifrados o volver a configurar cada credencial. Conserva una copia protegida separada de la base de datos.
- Los modelos oficiales se ofrecen únicamente con una credencial propia y el cifrado configurado. El prefijo `eco.openai.` y el dominio `api.openai.com` están reservados. Si utilizabas ese dominio en el catálogo global, retíralo antes de actualizar y migra la clave a su organización. Las tarifas y los destinos se definen en `openai-models.ts`.
- Solo el propietario puede consultar o modificar la configuración de la clave en `/assistant/openai`. GET devuelve indicadores, versión y fecha. PATCH comprueba la versión antes de guardar, sustituir o eliminar. AES-256-GCM vincula el secreto a la organización, proveedor y versión. La auditoría guarda acción y estado junto a la identidad y fecha. Evita trazas de cuerpos y cabeceras de autorización en el proxy, servidor y monitorización.
- Reemplazar una clave con modelos seleccionados invalida el consentimiento. Quitarla deshabilita el asistente de esa organización si tenía OpenAI seleccionado. Las peticiones ya enviadas pueden haber generado consumo. Revoca la clave antigua también en OpenAI.

## Flujo y seguridad

1. El webhook valida el secreto y persiste un sobre cifrado en TelegramInbox antes de devolver éxito. Una actualización se identifica por updateId, para el único bot de la instalación. El trabajador conserva el orden de trabajos disponibles por usuario, grupo y tema. Puede haber cuatro actores en paralelo. Los reintentos tienen espera creciente y recuperación por vencimiento de concesión.
2. Las entradas tienen clave por chat y mensaje. La voz se descarga en memoria desde Telegram, hasta 20 MB y cinco minutos. Los audios no se archivan en Eco. Se registra una referencia y se elimina el búfer tras el uso. Las transcripciones se cifran y la limpieza periódica vence las copias locales. Los datos estructurados, las versiones y la auditoría financiera se conservan por separado. Los mensajes en Telegram y el tratamiento del proveedor tienen sus propias políticas.
3. En grupos normales la IA recibe menciones, comandos propios y respuestas dirigidas al bot o a un formulario vigente. El atajo simple `700 agua` se mantiene tradicional en ese modo. En un tema dedicado o chat directo los textos y audios autorizados van al asistente. En grupos, `/clasico` permite pedir el canal tradicional. El modo de privacidad de Telegram puede impedir la recepción de mensajes espontáneos. No se borra automáticamente una conversación de grupo.
4. El intérprete recibe el texto libre o la transcripción completa junto con el modo del formulario, número de filas, campo y posición cuando proceda. Esto incluye consultas y continuaciones, que pueden consumir presupuesto de interpretación. Los comandos clásicos, las instrucciones locales de alertas y los importes o fechas exactos en sus respectivos campos se procesan en Eco. Los resultados de consultas se envían al usuario vinculado por privado. Un problema en el envío privado nunca autoriza publicar saldos en el grupo. Los formularios, la revisión de ese tema y los avisos tradicionales siguen visibles al grupo. Autoriza solo grupos financieros apropiados.
5. La extracción financiera acepta exclusivamente datos estructurados con campos reconocidos y evidencia. Los cálculos y la selección de entidades se resuelven en el servidor. No se envía al proveedor el historial del libro ni se le entregan herramientas de escritura. Las preferencias y los alias son personales. Se guardan al aceptar la sugerencia o al editar Ajustes. Usa `/olvidar` para borrar el contexto de consulta de ese tema.
6. Hay hasta 25 borradores por lote. Responde a la vista correspondiente para corregir. Usa los botones para seleccionar, separar, agrupar, añadir, editar, pausar o cancelar. Recupera vistas con `/borradores` y el código. Una confirmación de lote que excedería el límite de Telegram se divide manualmente en selecciones más pequeñas.
7. Un borrador pasa de DRAFT a SENDING al confirmar. La transacción de cada operación registra el identificador único en la cabecera, actualiza el borrador a SUBMITTED, registra auditoría y encola la actualización de Telegram. Un reinicio recupera envíos pendientes. Las operaciones independientes pueden tener resultados distintos. Ambas partes de un par se procesan juntas.
8. Las operaciones asistidas siempre entran en PENDING, también las de un propietario y los reenvíos. Solo una acción de revisión humana puede contabilizarlas. Si hay otro revisor en la organización el autor no puede aprobar la suya. Los pagos pendientes reservan capacidad, sin reducir saldos reales. Corregir una operación ya contabilizada o borrarla por orden de la IA no está habilitado. Requeriría una nueva acción versionada en Aprobaciones, con snapshot, bloqueo y revisión manual.
9. La web y Android consultan la bandeja abierta periódicamente. El servidor bloquea por operación y comprueba membresía, versión, período, moneda y referencias. En Telegram, una bandeja de salida se publica después del commit y se vuelve a intentar si falla. Revisar filas con ocho intentos agotados antes de reactivar la entrega. Los identificadores financieros impiden duplicar asientos aunque Telegram pueda duplicar una notificación tras un fallo de red.

## Interpretación del mensaje completo

El esquema estricto `eco_intents_v3` devuelve `intent`, `reads` y `operations`. La lectura pura usa `READ`. En un mensaje mixto prevalece la intención del borrador y se responden primero las consultas con los datos vigentes. El servidor comprueba hasta seis citas literales ordenadas, sin solapamiento, y las excluye al validar las evidencias de las operaciones. Una simulación citada como consulta no puede aportar el importe de un gasto. Solo el mensaje original puede activar instrucciones locales de configuración o valoración. Envía las alertas separadas de los registros.

La interpretación validada se cifra antes de entregar un informe. Un fallo de entrega permite reanudar el mismo mensaje sin volver a interpretar el audio. Si ya se entregó la consulta, se guarda solo la propuesta que falta procesar. Un cambio de versión del formulario invalida la respuesta pendiente. Cuando falla el proveedor o se agota el presupuesto, el respaldo local puede atender consultas reconocibles de solo lectura. Las operaciones requieren una interpretación válida y revisión humana.

### Herramientas de lectura

Cada lectura incluye una cita literal y hasta tres identificadores de herramientas, con un máximo de seis pasos por mensaje. El catálogo de `read-catalog.ts` se genera a partir de nombres permitidos. El intérprete recibe las descripciones y una selección explícita de fórmulas y reglas breves. `read-catalog.spec.ts` verifica sus fuentes en el código y la documentación. El modelo no puede abrir archivos del VPS ni introducir consultas SQL, argumentos libres, credenciales o identificadores de Eco. Este contexto adicional forma parte de la reserva de consumo de cada interpretación.

La propuesta del intérprete se contrasta con la pregunta. `queries/compose.ts` permite combinar un total, el mayor gasto, un desglose o la calidad de clasificación sobre los mismos gastos nativos. Las peticiones sobre conjuntos distintos llevan citas independientes. La conversión diaria tiene su propia herramienta `market_spend`. Una fecha o un filtro incompatible exige aclaración. Cada paso comprueba los permisos y cada respuesta financiera se entrega por privado.

### Memoria y aprendizaje

La versión `eco-es-3` conserva en `AssistantContext` la consulta activa y hasta dos anteriores durante 15 minutos por informe. El historial se limita al usuario, organización, chat y tema. Cada acceso comprueba rol, consentimiento, activación y caducidad. Cambiar de tema, revocar el acceso o ejecutar `/olvidar` impide reutilizar ese contexto. El esquema JSON es compatible con los contextos previos y no requiere migración.

Al continuar un informe, el intérprete puede recibir el identificador de herramienta, la unidad de calendario y un indicador de presencia de filtros por informe. Los textos anteriores, nombres, fechas exactas, monedas concretas, importes, identificadores internos, resultados y atajos guardados se quedan fuera de ese resumen. Los formularios tienen su propio contexto.

Eco conserva la cita completa de una continuación inequívoca aunque el proveedor la fragmente. Reformula las referencias en el servidor, valida el período y la moneda, y vuelve a calcular con los permisos vigentes. Esto evita una segunda llamada al modelo. Las señales de registro y las peticiones mixtas siguen su flujo de extracción. Una conversación sobre un informe nunca confirma ni aprueba operaciones.

Los comandos y ejemplos están en [Telegram](telegram.md#consultas-guardadas). El contexto efímero dura quince minutos. Solo `/guardar nombre` confirma un atajo. La memoria conserva hasta 16 informes por usuario, organización y destino. La tabla guarda definiciones cifradas con `TELEGRAM_DATA_KEY`, versión de concurrencia y vínculos a la membresía y al destino. Al retirar cualquiera de los dos se eliminan sus definiciones. Verifica que la clave siga disponible al restaurar una copia.

Las definiciones usan tipos de informe, filtros por identificador, períodos y, para preguntas autónomas compatibles, una firma de coincidencia exacta. Se excluyen audios, preguntas originales, respuestas e importes. Al reutilizar se vuelven a leer los datos actuales y se comprueban los permisos y los filtros. Los modelos externos no reciben las definiciones de atajos guardadas. Las compras puntuales, simulaciones, tendencias, proyecciones por hábitos, aperturas, auditorías y resultados parciales no generan atajos.

En **Calidad y mejoras**, el propietario ve consultas resueltas, aclaraciones, resultados parciales y reutilización por versión. Tres consultas distintas que requieren aclaración o tienen cobertura parcial en la misma organización, versión y familia de lectura generan una propuesta. `insights.ts` prepara una especificación de herramienta, un borrador de skill y un encargo para Codex con evidencia agregada y pruebas sugeridas. Aceptar la idea deja constancia de la decisión. La incorporación de código requiere revisión humana, pruebas y una publicación autorizada.

## Gastos dictados y precios de compras

Si se pide registrar un gasto y hay dudas sobre el motivo, el formulario permite confirmar el concepto citado cuando se muestra completo. Un concepto ausente o recortado requiere edición. La confirmación queda auditada en el borrador, conserva el importe y mantiene las demás dudas. Enviar a Aprobaciones y aprobar siguen siendo acciones independientes.

En los gastos de voz o texto del asistente, una cuenta indicada aporta su moneda. Si faltan ambas, Eco busca la cuenta activa de la organización configurada con `/cuenta`, igual que el registro clásico. Muestra su moneda como predeterminada y permite elegir la cuenta. Una divisa explícita se respeta y una contradicción requiere revisión. En Eco, «peso» y «pesos» corresponden a MN. Este valor predeterminado de grupo se limita a gastos asistidos y excluye documentos, cambios, transferencias y deudas.

En privado se ofrece otra moneda si los tres últimos gastos aprobados del mismo usuario con ese concepto normalizado coinciden en otra divisa. La muestra se limita a 250 movimientos recientes de la organización y descarta las cuentas inactivas para hacer la sugerencia. Aceptar la recomendación solo modifica el borrador. Si cambia la moneda propuesta mientras el formulario está abierto, los botones antiguos piden revisar la nueva vista.

El extractor conserva evidencia literal. El concepto de un gasto nuevo se revisa para separar expresiones como «olvidé reportar» o instrucciones de clasificación. Se conserva el propósito de la compra. Una descripción pedida expresamente o editada por el usuario tiene prioridad. Esta limpieza no ejecuta instrucciones ni agrega información a otros campos.

Las preguntas sobre precios usan el lector de gastos aprobados. Se contrastan el artículo, el período, la descripción, la cantidad y el cálculo de la nota. Se muestra el precio unitario deducido solo si las comprobaciones coinciden. El lector funciona sin una segunda llamada al modelo ni acceso del proveedor al historial. Las notas libres quedan en Eco. Para ampliar la gramática y revisar sus límites, consulta `apps/api/src/modules/assistant/queries/README.md`.

## Documentos

Adjunta un archivo con pie `/importar`. Se admiten CSV UTF-8 de hasta 128 KiB, una línea por operación y hasta 25 operaciones. Se aceptan comas o punto y coma como separador y comillas dobles. Todas las columnas deben estar reconocidas. No se evalúan fórmulas ni se ejecutan archivos. Para cantidades usa un importe positivo y tipo separado.

```csv
tipo;importe;descripcion;fecha;cuenta;moneda;categoria
gasto;125,50;Agua;2026-01-09;Caja;MN;Servicios
```

El archivo puede indicar también destino, recibes, moneda_destino, persona, sentido, deuda, vencimiento, proyecto, etiqueta y nota. El servidor conserva la referencia del mensaje y huella del archivo. El CSV produce borradores revisables. La confirmación busca coincidencias con el libro. La selección permite excluir filas ya registradas.

El adaptador de chat tiene soporte opcional para `documents` con formatos `jpeg`, `png`, `pdf` o `xlsx`. Habilita solo los que el servidor de modelos realmente admita. Debe aceptar contenido de imagen o archivo en base64, devolver CSV estructurado y aplicar un límite de entrada conocido `documentTokenLimit`. Ese límite se utiliza para reservar presupuesto. El máximo de archivo es 4 MiB. No hay lector binario local de Excel ni OCR integrado. Un proveedor sin esa capacidad se omite. Revisa cada fila y el total contra el documento original. La extracción de un modelo puede omitir o confundir líneas. No se importan automáticamente movimientos ni se corrigen discrepancias.

## Extensión y mantenimiento

- En `modules/assistant/operations.ts` define el esquema y la evidencia. En `capabilities.ts` registra el tipo, campos, versión, DTO y servicio responsable. Añade validación determinista y casos de prueba al dominio antes de presentar una intención nueva. Para nuevos ApprovalKind actualiza también los contratos compartidos y los clientes.
- Para nuevas lecturas amplía `read-catalog.ts`, `queries/intent.ts` y el registro de informes de `queries/reports.ts`. Declara filtros admitidos y limita período y filas. Prueba autorización y que el libro no cambie. Los informes programados son independientes del contexto interactivo. Las simulaciones distinguen hechos y supuestos.
- Las conciliaciones consideran el signo de la diferencia y hasta tres movimientos independientes. La similitud es local y explicable. No hay embeddings externos ni correcciones automáticas. Para nuevos tipos de alerta amplía `alerts/definition.ts` y `alerts/evaluate.ts`, conservando la deduplicación de entregas.
- Para modelos compatibles cambia el catálogo. Para un protocolo nuevo implementa los contratos de `providers.ts`, registra el adaptador en el módulo e incluye pruebas del esquema, coste, timeout, errores y revocación durante una llamada. No agregues acceso a Prisma ni métodos financieros al proveedor.
- El panel de mejoras está restringido al propietario. Muestra propuestas por frecuencia, evidencia, esfuerzo y riesgo. Permite aceptar, descartar, reabrir y copiar una propuesta o un borrador de skill. No se ejecuta ni se transmite código. `/opinion util`, `/opinion incorrecto` y `/opinion falso positivo` recogen señales voluntarias. La frecuencia de correcciones o de opiniones no equivale a precisión estadística. Para medir precisión se necesita un corpus anotado y representativo con evaluación humana.
- Para comparar versiones, conserva casos sintéticos y resultados esperados de `operations.spec.ts`, `flow.spec.ts`, `providers.spec.ts`, `queries` e `inspection`. Versiona el esquema y el identificador TOOL_VERSION. Evalúa cada versión contra los mismos casos, comparando cantidades en centavos, moneda, entidades, falsos positivos, llamadas y latencia. Los modelos externos deben verificarse por separado con material autorizado.
- Las cuatro skills de desarrollo se encuentran en `.agents/skills/`. La de dominio incluye las aprobaciones. Las capacidades operativas viven exclusivamente en TypeScript.

## Verificación y migraciones

La migración aditiva `9b_consultas_guardadas` crea `assistant_query_memories` después de los destinos de Telegram en el orden lexicográfico de Prisma. Se necesita regenerar el cliente Prisma. No requiere copiar datos previos ni cambiar claves. Una versión anterior de la API puede ignorar esta tabla durante una reversión.

Las migraciones aditivas `7_asistente` y `8_herramientas` agregan procedencia, versiones, buzones de trabajo, borradores, preferencias, consultas, alertas y métricas. La migración `9_escucha_telegram` añade el modo y la fecha de activación del destino y un vínculo personal único. Los temas existentes quedan en modo normal. La nueva versión del consentimiento requiere aceptarlo de nuevo. La migración `10_claves_organizacion` crea la tabla de credenciales cifradas con una fila por organización. Los movimientos existentes conservan su estado. La cuenta de producción requiere un respaldo verificado y una publicación autorizada por CI/CD. No ejecutes las pruebas de integración sobre esa base.

Usa una base PostgreSQL local, temporal, exclusiva y con nombre terminado en `_test`. Desde `apps/api`, con DATABASE_URL apuntando exclusivamente a esa base, aplica `pnpm exec prisma migrate deploy --schema src/prisma/schema.prisma`. Genera el cliente con `pnpm exec prisma generate --schema src/prisma/schema.prisma`. Configura ECO_TEST_DATABASE_URL con la misma URL y RATES_SYNC en off. Ejecuta `pnpm exec jest --runInBand` y `pnpm run build`. Ejecuta también pruebas y compilación de web y shared. Deja la verificación nativa para cuando se retome Android. La prueba integral utiliza Fastify, la cola real y PostgreSQL, sustituyendo el transporte Telegram y los modelos por dobles controlados.

## Web de escritorio y navegador móvil

En `apps/web` ejecuta `pnpm test` y `pnpm run build`. Con Playwright y su Chromium disponibles ejecuta `node scripts/check-asistente.cjs`. Si el entorno proporciona otro ejecutable compatible, se puede indicar mediante `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`. La prueba carga la compilación de `dist`, intercepta las peticiones con datos ficticios y deja las capturas en la carpeta temporal que indica al comenzar.

Se prueban el consentimiento y los alias, los límites de consumo, la revocación de un tema, los avisos largos, la aprobación múltiple con fallo parcial y el rechazo de versiones antiguas. Una pérdida de permisos durante la edición debe retirar de pantalla los detalles y cerrar los diálogos. Las pruebas de `tests/assistantSession.test.mjs` fuerzan cambios de organización, de cuenta y de rol mientras una petición está en curso, incluida la renovación simultánea de sesión.

## Comprobación de voz local

Con la API ya compilada, `node scripts/check-asistente-voz.mjs carpeta puerto modelo` en `apps/api` prueba el adaptador de Eco contra un servicio compatible en `127.0.0.1`. Usa exclusivamente seis muestras sintéticas Ogg Opus llamadas `p0.ogg` a `p5.ogg`, en el orden de las frases de referencia incluidas en el script. La herramienta comprueba las palabras y cifras esperadas y la separación entre consulta, registro y petición mixta. Devuelve un código de salida distinto de cero si falla algún caso. No necesita tokens ni acceso a Eco, a Telegram o a la base de datos.

La prueba del 19 de diciembre utilizó Piper 1.3.0, voz es_MX-ald-medium, y whisper.cpp con un hilo en CPU. Tiny superó 1 de 6 casos completos y Small Q5_1 superó 2 de 6. Los dos separaron bien el tipo general de las seis intenciones, pero hubo fallos en palabras y cantidades. En una muestra Small devolvió 1000 en lugar de 3000. Las seis muestras no son representativas del español cubano ni constituyen una medición de precisión en uso real. Los modelos siguen desactivados. La confirmación de voz llama la atención sobre las cifras y las monedas sin publicar la transcripción en el grupo. Validar los modelos candidatos con un conjunto de audios autorizados que cubra cifras, acentos y ruido antes de elegir uno.

## Registro de validación local

Se aplicaron las once migraciones en una base temporal PostgreSQL 16 vacía. La ejecución final de la API pasó 503 pruebas de 37 suites, incluidas las pruebas con PostgreSQL. Se comprobaron la recepción HTTP con Fastify, chat directo sin grupos, cambio explícito entre dos organizaciones, modos de escucha, claves de dos organizaciones en paralelo, roles, rotación simultánea, revocación, errores HTTP sin secretos, idempotencia, recuperación, audios consecutivos, peticiones mixtas, correcciones, selección de lote, documentos CSV, origen PENDING, seis tipos financieros, pagos y aprobaciones simultáneas, cierres, cambios de moneda, permisos y aislamiento. La prueba de saldo de apertura usa un reloj fijo y fechas explícitas para evitar que cruzar la medianoche de APP_TZ altere los datos de prueba.

TypeScript y las compilaciones de API, shared y web pasaron. La web pasó 49 pruebas en seis suites y los controles de navegador con Chromium en 320, 390, 768 y 1366 px con datos de prueba y temas claro y oscuro. Antes de la pausa Android pasó 73 pruebas de JVM de la variante de prueba. Se validaron las cuatro skills con quick_validate.py. No se pudo ejecutar un lint real de API porque el repositorio no incluye configuración de ESLint. El script web de lint solo imprime un texto. Vite advierte sobre paquetes de más de 500 kB.

Quedan pendientes la validación en Telegram real, la prueba en Android físico y la evaluación con audios cubanos y documentos autorizados frente a proveedores reales. Los servicios externos se simularon. La prueba de voz local se ejecutó por separado con datos sintéticos. El entorno de pruebas se retiró. No se publicó en producción.
