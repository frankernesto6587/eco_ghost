# Consultas privadas de Eco

`QueryModule` exporta `QueryService`. El orquestador recibe el texto y entrega los informes por el canal privado verificado de Telegram. El servicio desconoce el transporte y devuelve texto plano, una petición de aclaración o `null` si no reconoce la pregunta. Los cálculos se ejecutan en el servidor, sin enviar datos contables a modelos externos.

## Ejemplos de uso

| Pregunta | Lectura |
|---|---|
| ¿Cuánto gasté en ocio este mes? | Flujo de gastos de la categoría y sus descendientes |
| ¿Y el mes pasado? ¿Cuál fue el mayor gasto? Excluye el gimnasio | Tres mensajes de continuación que conservan el filtro y el período |
| Compara gastos en ocio este mes con el mes anterior | Totales nativos y diferencia por moneda |
| Gastos en cuenta Caja, etiqueta Viaje, proyecto Casa, usuario Ana | Intersección de entidades con nombres exactos o alias personales |
| Gastos por cuenta, por proyecto, por usuario o por categoría | Un desglose por consulta |
| ¿Con cuánto dinero amanecí hoy? | Apertura estimada por moneda y cuenta activa |
| Amanecer y gastos de hoy y 5 días atrás | Seis días, hoy y los cinco anteriores, con una tabla por moneda |
| ¿Con cuánto amanecí los últimos 5 días? | Cinco días en total, incluido hoy |
| ¿Cuánto tengo disponible? ¿Qué cuentas tienen saldo negativo? | Saldos aprobados en cuentas activas al cierre del día indicado |
| ¿Quién me debe dinero? ¿Cuánto le debo a Pedro? | Importes pendientes de deudas aprobadas por persona y moneda |
| ¿Cuánto he cambiado? ¿A qué tasa promedio compré dólares? | Pares aprobados una sola vez, con tasa ponderada según los importes recibidos |
| ¿Qué operaciones tengo pendientes de aprobar? | Solicitudes de IA del tema actual, sujetas al rol vigente |
| ¿Cómo ha evolucionado mi patrimonio? | Dos cortes del patrimonio financiero estimado por moneda |
| ¿Cómo evolucionan mis gastos? | Gráfico textual mensual, entre tres y doce meses |
| ¿Qué gastos son recurrentes? | Sugerencias por descripción similar y tres o más apariciones |
| ¿Qué gastos están sin categoría? | Cobertura de la clasificación y total sin clasificar |
| ¿Dónde puedo ahorrar? | Principales partidas con una reducción hipotética del 10 % |
| ¿Cuánto podría gastar este mes según mis hábitos? | Media de los tres meses completos previos y proyección al ritmo del mes |
| Si gasto 500 USD | Saldo conjunto o de la cuenta seleccionada tras el gasto supuesto |
| Si pago todas mis deudas pendientes | Saldo tras pagar las deudas por pagar aprobadas, sin anticipar cobros |
| Si reduzco los gastos de ocio un 10% | Efecto retrospectivo en los presupuestos nativos aplicables |
| Si cambio 20 USD a MN a tasa 400 | Cambio hipotético con una tasa explícita en unidades de destino por unidad de origen |

Los nombres son ilustrativos. Los campos identificados deben existir en la organización. Los períodos admiten fechas ISO o día/mes/año, hoy, ayer, esta semana, el mes pasado, meses por nombre y últimos N días o meses hasta un máximo de 366 días. El flujo sin período usa el mes natural actual. La comparación por defecto usa el período anterior según `resolveRange`. Los intervalos inclusivos se convierten al huso `APP_TZ`. Por defecto se muestran cifras por moneda nativa. Solo se suman en una moneda común al pedir conversión.

## Gastos convertidos

`conversation.ts` valida el alcance del contexto temporal y proyecta solo metadatos para el intérprete. `follow-up.ts` distingue entre cambiar de período, recuperar el informe anterior y corregir la unidad del resultado. `period.ts` valida los meses nombrados contra `APP_TZ`. «Este mes» conserva el mes natural. «Mes en curso», «lo que va del mes» y «¿Y este, por cuánto voy?» tras un informe mensual se limitan a hoy inclusive. El atajo correspondiente usa `este mes hasta hoy` para recalcular ambas fechas. Las continuaciones dependientes de otro informe no se reconocen como preguntas autónomas guardadas.

«Gastos en USD» filtra las cuentas en esa moneda. «Gastos en MN convertidos a USD» limita el origen y solicita una unidad de presentación diferente. «Gastos en dólares incluyendo lo gastado en MN con las tasas de cambio» consolida todas las monedas. El seguimiento «¿Y este mes?» conserva los filtros. Si el destino es dudoso, se pide aclaración.

`market-spend.ts` usa `flowWhere` y una instantánea con aislamiento `RepeatableRead`. La valoración se ejecuta en memoria. Para la moneda estadística coincide con el criterio de Analítica y usa `marketAmount` por fecha de gasto. La tasa manual de la organización prevalece sobre la referencia. El informe distingue estimaciones de FIFO y tasas anteriores, omite totales incompletos y señala su cobertura. El máximo es de 10.000 gastos por período y de 10.000 movimientos aprobados del libro si hay que reconstruir la valoración. Las cuentas archivadas aportan su historia.

## Consultar el precio de una compra

«Las tejas que compré ayer, ¿cuánto me costaron?» y «El costo de las tejas de ayer, ¿cuánto fue?» son consultas completas. El orquestador mantiene el producto y su pregunta juntos. Una orden independiente en el mismo mensaje conserva su propio flujo de borrador.

El informe busca palabras completas en descripciones de gastos de la organización mediante `flowWhere`, con fechas de Eco, los filtros indicados y un máximo de 2.000 candidatos. Si hay más, solicita acotar la consulta. Las coincidencias múltiples se presentan por separado. La respuesta detallada se envía por privado.

Con una sola compra, se verifica la versión del gasto antes de leer su nota. Para una descripción como «4 tejas + transporte», la línea de la calculadora `Importe · 1250*4+3000 = 8000.00` permite inferir 1.250 por unidad y 5.000 por las tejas. La suma se comprueba en centavos frente al importe registrado. Deben coincidir el número y orden de los conceptos y las cantidades de los productos. Una fórmula que no se puede verificar, una cantidad repetida o un artículo ambiguo impiden atribuir un precio unitario. Sin nota, una compra simple como «4 tejas» permite indicar el promedio aritmético exacto por unidad. No se divide el importe de una compra mixta entre las unidades de un solo artículo.

El seguimiento «¿Y cada una?» usa el contexto de quince minutos. Solo se guarda una referencia al movimiento, su versión y la posición del producto en la descripción normalizada. Se vuelve a consultar el movimiento aprobado con los permisos vigentes. Al caducar el contexto o cambiar la compra se pide precisar el producto de nuevo.

## Seguridad y persistencia

- `Configuration.recheck` comprueba usuario, grupo, tema, rol, organización, configuración y consentimiento antes de la lectura y de devolver los datos. La entrega privada comprueba el acceso otra vez.
- `intent.ts` y `period.ts` convierten texto español a una intención y filtros tipados. Se aceptan alias personales del usuario para la organización actual. Una entidad desconocida, ambigua o incompatible provoca una aclaración. El vocabulario local es acotado. El informe siempre identifica el período y los filtros aplicados.
- El estado temporal se conserva en `AssistantContext`. Los informes confirmados por el usuario se guardan aparte en `AssistantQueryMemory` con `memory.ts` y `recipe.ts`. Su clave agrupa organización, usuario, chat y tema. Guarda 15 minutos de filtros por ID, intención, período y ámbito de consentimiento. Cada actualización exige que coincida la versión leída. Una colisión solicita repetir la pregunta. No contiene importes, transcripciones ni resultados. El trabajador de entrega elimina contextos caducados. El comando `/olvidar` borra de inmediato el contexto propio de este tema.
- Las simulaciones no guardan contexto. Los informes programados usan `supports(a,text)` para validar y `ask(a,text,{stateless:true})` para ignorar por completo el contexto. Requieren una pregunta autosuficiente.
- Las lecturas usan `flowWhere`, `COUNTED`, `computeAccountBalances`, `DebtsService`, `ApprovalsService`, `AnalyticsService` y `BudgetsService`. Para informes nativos se solicita `NATIVE`. Las conversiones usan la valoración pura sin actualizar la caché FIFO. Las consultas no escriben solicitudes ni ejecutan comandos de aprobación.
- Los informes de pendientes y rechazados filtran los identificadores vinculados al tema antes de invocar Aprobaciones. Los contadores ven las suyas y los revisores ven las permitidas. La bandeja avisa si la lectura se limita a las primeras 200 solicitudes. El resto de los informes financieros computa únicamente movimientos aprobados, sin borrar.

## Criterios y límites

La apertura usa una instantánea PostgreSQL de lectura repetible. Exige fecha contable y registro anteriores a medianoche y, si consta, aprobación también anterior a medianoche. Así quedan fuera gastos contabilizados hacia atrás que se introdujeron hoy. En filas antiguas sin hora de aprobación se confía en la de registro. Una reconstrucción histórica exacta puede requerir versiones de asientos editados, eliminados o cuentas archivadas. Esta cifra tampoco acredita el efectivo físico.

Una consulta de apertura admite de uno a siete días y puede filtrarse por cuenta o moneda. Si se piden varios días o se añade «y gastos», la misma instantánea muestra en columnas separadas el saldo de medianoche y los gastos anotados cada día. Solo cuenta gastos vigentes y aprobados, agrupados por la fecha local de alta (`createdAt`), incluso si se contabilizaron con una fecha anterior. Excluye ajustes y movimientos de deudas. Si la aprobación corresponde a otro día, la tabla añade el día de alta, la fecha de aprobación y el importe ya incluido en los gastos. Los cortes y las agrupaciones respetan `APP_TZ`. Por encima de 10.000 gastos o si no caben las aclaraciones en Telegram, Eco pide acotar la consulta.

Los flujos excluyen ajustes, traspasos, cambios y movimientos de deudas. Los saldos sí incluyen sus efectos. Para patrimonio se consideran todas las cuentas y se compensa el flujo acumulado de préstamos y pagos aprobados en cada corte. El resultado es una estimación basada en el libro de Eco. No incluye bienes externos ni precios de mercado. La tasa ponderada usa el total entregado dividido por el total recibido para cada par ordenado de monedas. Los cambios simulados redondean una vez al centavo de destino y omiten comisiones.

Las proyecciones son hipótesis, sin garantía de gasto futuro. Los meses anteriores sin actividad cuentan como cero. Una categoría presupuestada puede contener subcategorías. Los límites se conservan en la simulación y no se suman presupuestos solapados. El informe de recurrencias es una heurística por descripción. Las listas largas se abrevian, los pares se limitan a 2.000 por lectura y el informe se corta en líneas completas para Telegram.

## Extensión y pruebas

Para incorporar una intención, amplía `Kind`, su reconocimiento en `intent.ts` y el registro exhaustivo de `Reports` con sus filtros y política de período. Utiliza las lecturas del dominio y escribe pruebas del analizador y de integración por organización, estado y moneda. Si hace falta escribir datos financieros, esa acción pertenece al circuito de borrador, confirmación y aprobación.

Ejecuta en `apps/api` con `pnpm exec jest --runInBand src/modules/assistant/queries`. Las pruebas de PostgreSQL requieren `ECO_TEST_DATABASE_URL` para una base local de prueba migrada. Sin esa variable se omiten. Usan una organización sintética independiente y eliminan solo sus propios registros. Verifica el tipado con `pnpm exec tsc --noEmit --incremental false`.
