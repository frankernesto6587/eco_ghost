# Revisión de movimientos y conciliación

El módulo `apps/api/src/modules/assistant/inspection/` responde consultas privadas y prepara indicios para los formularios y las alertas. Las consultas usan datos de Eco en una transacción de lectura con una instantánea consistente. El servicio comprueba la membresía, la autorización del tema y el consentimiento antes y después de leer. El envío del resultado corresponde al orquestador.

## Consultas útiles

- «Revisa los gastos duplicados de esta semana».
- «Busca gastos sin categorizar este mes».
- «Analiza los gastos inusuales de los últimos 15 días».
- «Me faltan 7000 pesos en efectivo. Revisa si tengo gastos duplicados».
- «Conté 1850,50 en Efectivo MN».
- «Tengo 6000 MN entre Caja y Bolsillo y faltan más de 40000 MN por anotar, revisa duplicados».
- «Muéstrame el historial de cambios de Tarjeta».

Si hay varias cajas compatibles, Eco pide el nombre de la cuenta y la moneda. Para revisar una suma, nombra de dos a seis cuentas activas de la misma moneda, por ejemplo «entre Caja, Bolsillo y Tarjeta». Si falta una cuenta, se repite o los nombres son ambiguos, Eco pide aclaración. En conciliación, «pesos» se interpreta como MN. No se convierten importes de otras monedas. La auditoría de cambios y los movimientos eliminados están reservados a propietarios y administradores. Los contadores ven lo aprobado y sus propios pendientes.

## Cómo interpretar las señales

La detección compara operaciones de la misma moneda, clase y sentido con hasta tres días de diferencia y un margen de importe del 5 %. Distingue cuentas, fecha, categoría, autor y canal. Compara conceptos mediante palabras compartidas, equivalencias locales y el índice de Dice de grupos de tres caracteres. Dos conceptos diferentes pueden coincidir por fecha, cuenta e importe. Las repeticiones históricas en al menos tres días anteriores reducen el peso. La confianza clasifica indicios. No equivale a una probabilidad calibrada.

Se destaca un gasto que al menos triplica la mediana de cinco o más gastos aprobados anteriores de su categoría. Si cuatro o más operaciones anteriores del mismo concepto usan otra categoría al menos el 80 % de las veces, Eco sugiere revisar la clasificación. También identifica movimientos sin categoría, pares inconsistentes y posibles errores de un cero cuando existen al menos tres antecedentes del importe alternativo.

## Conciliación

La diferencia se calcula como **saldo físico menos saldo registrado**. El registrado procede de `computeAccountBalances` e incluye únicamente movimientos vivos aprobados. El último `CashCount` se muestra con el saldo de aquel momento. Cuando solo se declara la diferencia, el físico calculado se identifica como implícito.

En una revisión conjunta, el importe contado corresponde al grupo completo. Eco suma los saldos de las cuentas elegidas y muestra también **libro menos físico**, el signo útil para estimar salidas pendientes de justificar. Las dos piernas de una transferencia interna se compensan en la suma y se excluyen de las hipótesis. De un cambio de divisas solo entra la pierna de la moneda revisada. Cada conteo histórico se identifica con su cuenta y fecha. Pueden corresponder a momentos distintos, por lo que se mantienen separados y la búsqueda conjunta usa el período indicado o los últimos 30 días.

- Si faltan 7000 MN, la diferencia es −7000 MN. Una salida real pendiente de 7000 MN podría explicarla. Un gasto registrado dos veces tendría el signo contrario.
- Si sobran 7000 MN, un gasto duplicado de 7000 MN sería compatible con el signo y el importe.
- Los importes pendientes, eliminados o editados sirven para evaluar hipótesis. Para una cuenta equivocada se busca un importe idéntico en otra cuenta de la misma moneda.
- Se comparan coincidencias individuales y grupos de dos o tres señales independientes entre las 32 con mayor respaldo. Cada operación se usa como máximo una vez por hipótesis, incluso si es un par. Se descartan compensaciones de signos opuestos.

El servicio conserva los estados, importes y saldos existentes. Una coincidencia requiere verificar los comprobantes y las cuentas. Un movimiento omitido puede carecer de evidencia en Eco.

## Límites y verificación

La ventana predeterminada cubre 30 días. Para fechas explícitas se usa el mismo analizador de períodos del módulo de consultas, con cortes en APP_TZ. Cuando hay un último conteo, la conciliación arranca en ese punto con un máximo de 90 días. Eco examina como máximo 200 movimientos recientes y 600 de referencia, con un historial adicional de hasta 90 días. Las alertas usan hasta 30 días desde la última revisión. La auditoría consulta hasta 100 eventos asociados a los movimientos visibles. Las vistas limitadas indican cuándo conviene acotar la búsqueda. Una consulta sin resultados suficientes no certifica que el libro esté correcto.

Las pruebas deterministas se ejecutan en `apps/api` con `pnpm exec jest --runInBand src/modules/assistant/inspection`. Las pruebas de integración se ejecutan mediante `pnpm exec jest --runInBand src/modules/assistant/inspection/inspection.postgres.spec.ts src/modules/approvals/approvals.postgres.spec.ts` con `ECO_TEST_DATABASE_URL` apuntando a PostgreSQL local de pruebas con las migraciones aplicadas. Cada prueba utiliza una organización sintética distinta.

### Compra de divisa anotada también como gasto

Hay un caso adicional de comparación entre tipos. Dos salidas de la misma cuenta en tres días, una de gasto y otra de cambio, pueden corresponder a un mismo pago. Se exige una diferencia máxima de 0,5 %, una referencia distintiva compartida y que ambos conceptos mencionen la misma divisa admitida (dólares o euros). Se apartan comisiones e impuestos identificados. El aviso es de confianza media y requiere comprobar los comprobantes. Un gasto duplicado por sí solo explica un exceso físico respecto al libro. También puede ocultar parte de un faltante por gastos pendientes de anotar.

Eco separa «faltan 7000 MN» de «faltan más de 40000 MN por anotar». El primer dato expresa un faltante físico. El segundo expresa una estimación declarada de gastos omitidos, con un mínimo de 40000,01 MN. También se admite una cifra concreta, «al menos», «hasta» o «entre 40000 y 45000 MN». La comparación usa centavos enteros.

**Ejemplo sintético**. Caja registra 300 MN y Bolsillo 4700 MN. El total registrado es 5000 MN y la persona declara haber contado 6000 MN. Libro menos físico da −1000 MN. Los gastos omitidos por sí solos no explicarían el efectivo de más.

Si un gasto aprobado de 42000 MN y un cambio aprobado con salida de 42100 MN fueron un único pago y el cambio es correcto, el libro hipotético aumentaría en el importe del gasto, hasta 47000 MN. Si la única diferencia restante fueran gastos omitidos, quedarían por justificar 47000 − 6000 = **41000 MN**. Esa cifra entra en el rango declarado. Solo los comprobantes permiten saber si realmente hubo duplicación o si falta algún otro ingreso o gasto.

El informe contrasta la situación registrada con hasta tres pares alternativos. Cada escenario considera un solo par vivo y aprobado, con la divisa de destino verificada. No se suman hipótesis entre sí ni se ajustan saldos, conteos o movimientos.
