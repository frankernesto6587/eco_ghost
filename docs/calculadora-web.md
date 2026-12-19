# Calculadora de Eco en la web

En el celular, toca un importe para abrir la calculadora. En PC puedes escribir directamente o pulsar el icono de calculadora. Ambas formas admiten suma, resta, multiplicación, división y paréntesis. Puedes escribir o pegar hasta 160 caracteres.

- Al abrir un valor existente, un dígito sustituye la selección y un operador continúa la operación. Toca una cifra para situar el cursor.
- **Listo** aplica la operación al formulario. **Cerrar** o **Esc** descartan los cambios del teclado. Para guardar el movimiento usa el botón habitual del formulario.
- En **Importe**, la operación queda visible con el resultado debajo. Eco añade una línea en **Notas** y la actualiza si cambias la fórmula. Puedes editar o eliminar esa línea. Al reabrir la transacción, Eco recupera la expresión si coincide con el importe guardado.
- Solo el importe principal de la transacción genera una nota. **Recibes**, las deudas, los pagos, los presupuestos, las tasas y los topes admiten las mismas operaciones sin añadir texto.
- Para quitar un tope de autoconfirmación, vacía el campo. Las expresiones incompletas, las divisiones entre cero y los resultados fuera de rango impiden el guardado.

## Ejemplos

| Entrada | Importe |
| --- | ---: |
| `10*(4+60)+5` | 645.00 |
| `1,250` o `1.250` | 1.25 |
| `1250`, `1,250.00` o `1.250,00` | 1,250.00 |
| `19,95 × 3` | 59.85 |
| `10 / 3 * 3` | 10.00 |

## Implementación y verificación

`apps/web/src/lib/calculation.ts` evalúa una gramática aritmética limitada mediante fracciones de enteros. Redondea una vez al terminar, a centavos para el dinero y a seis decimales para las tasas. La API sigue recibiendo importes numéricos en centavos y tasas numéricas. La expresión del importe viaja como texto en la nota existente.

`CalculationInput` comparte el cálculo entre los campos y `CalculatorPad` mantiene un borrador hasta pulsar **Listo**. `amountNote.ts` comprueba la fórmula y el importe al recuperar una nota. El límite de 500 caracteres del editor de transacciones incluye la línea de cálculo.

Ejecuta `pnpm --filter @ecoghost/web test` para las pruebas de cálculo y notas y `pnpm --filter @ecoghost/web build` para comprobar TypeScript y compilar. Para verificar el flujo de alta en una cuenta de prueba, escribe una nota y usa el primer ejemplo. Comprueba que el formulario mantenga la nota y una sola línea `Importe · 10*(4+60)+5 = 645.00`, y que el importe de la petición sea `64500`. Prueba también a corregir la operación, cancelar el teclado y crear otra transacción.
