# Fondo de Eco en la web

## Qué verá el usuario

La red destaca en la cabecera y los márgenes del panel. La intensidad baja en las vistas de trabajo. Las tarjetas, los gráficos y las tablas mantienen sus superficies opacas. La red es decorativa y se genera con coordenadas sintéticas, tiempo y movimientos del navegador. El motor no recibe datos financieros ni envía peticiones de red.

En **Configuración → Apariencia → Fondo de Eco** se puede cambiar el modo y la intensidad de 0 a 100 %. En el celular se entra por **Más → Configuración**. La opción inicial es **Interactivo al 65 %**.

| Modo | Comportamiento |
| --- | --- |
| Desactivado | Solo queda la base del tema. Se libera el lienzo. |
| Estático | Se dibuja una escena fija que se adapta al tema y al tamaño. |
| Animado | Las curvas, pulsos y partículas se mueven de forma autónoma. |
| Interactivo | Añade profundidad y luz en respuesta al cursor y un desplazamiento suave al hacer scroll. |

La intensidad cero también libera el lienzo. El modo elegido se recupera al subirla. La clave `ecoghost_background` de `localStorage` guarda únicamente el modo y la intensidad en cada navegador. Si el almacenamiento está bloqueado, los cambios duran hasta recargar. Los valores inválidos se normalizan.

El movimiento reducido del sistema congela la escena y los colores forzados la ocultan. Ambas preferencias se detectan en vivo y conservan la elección original. Los botones de opción y el deslizador admiten teclado y tienen etiquetas en español e inglés. Los gestos táctiles quedan disponibles para navegar y desplazarse.

## Arquitectura

La web ya usa React, React Router, TypeScript estricto, CSS Modules y Zustand. **Canvas 2D** permite dibujar las curvas y simular la profundidad de los nodos con una proyección sencilla. La implementación usa las dependencias existentes y funciona sin requerir WebGL.

`apps/web/src/App.tsx` monta `EcoBackground` dentro de `BrowserRouter` y fuera de `AppRoutes`. El lienzo, la escena y el reloj se conservan al navegar. Las cuatro capas son la base del tema, la red, un velo del color de fondo y el contenido de la ruta. El fondo tiene posición fija, queda fuera del árbol de accesibilidad y deja pasar los eventos del puntero. El aislamiento de `#root` mantiene la decoración detrás de la interfaz. La envoltura de las rutas y la pantalla de acceso dejan ver la nueva capa sin desplazar los componentes.

Los módulos están en `apps/web/src/components/background/`.

- `config.ts` reúne los valores iniciales, el brillo, la densidad, el movimiento y los límites de calidad. El lienzo lee `palette(isDark).accent` de `src/theme/palette.ts`. El CSS emplea las variables del tema, entre ellas `--eco-bg`, `--eco-accent` y `--eco-accent-weak`.
- `scene.ts` proyecta 26 nodos y siete corrientes con profundidad. Las curvas centrales de Bézier comparten tangentes en sus uniones. Las estelas recorren esas mismas curvas. La composición móvil acerca varios nodos a los márgenes.
- `engine.ts` conserva un solo bucle de `requestAnimationFrame`. El avance se calcula según el tiempo transcurrido, limitado a 50 ms por paso. La cámara suaviza la entrada del puntero y del scroll. El motor dibuja sin actualizar el estado de React en cada cuadro.
- `EcoBackground.tsx` y sus estilos integran el tema, el velo y la alternativa estática CSS. `preferences.ts` y `BackgroundControls.tsx` aíslan los ajustes del resto de la aplicación.

La intensidad elegida se multiplica por el factor de la sección y por 0,78 en tema claro. Un panel lateral o diálogo abierto reduce más la presencia del fondo.

| Sección | Panel | Cuentas | Configuración | Acceso | Transacciones | Análisis | Otras |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Factor | 1 | 0,64 | 0,55 | 0,52 | 0,36 | 0,26 | 0,32 |

## Rendimiento y recuperación

El motor limita tanto el ancho y alto efectivos del lienzo como la densidad de trazos. Ajusta la calidad ante pérdidas de fluidez sostenidas y la recupera tras varios segundos estables. El límite de píxeles se aplica al área total antes de redondear las dimensiones.

| Calidad | Objetivo | DPR máximo | Píxeles | Hilos por corriente, hasta |
| --- | ---: | ---: | ---: | ---: |
| Alta | 60 FPS | 2 | 2 400 000 | 9 |
| Media | 60 FPS | 1,35 | 1 450 000 | 5 |
| Reducida | 30 FPS | 1 | 900 000 | 3 |

Al ocultar la pestaña o salir de la página se cancela el bucle. Al volver, el reloj evita acumular la pausa. El modo estático responde al cambio de tamaño y tema sin mantener un bucle. Si el navegador carece del contexto 2D o lo pierde, aparece una composición CSS estática. Al restaurar el contexto se recuperan la escala y la paleta activa. El desmontaje desconecta el observador de tamaño, retira los eventos, cancela el cuadro pendiente y reduce el búfer a un píxel.

### Mediciones en el panel

Se midió el panel con datos ficticios, tema oscuro e intensidad del 65 % en Chromium sin interfaz gráfica en el VPS. Tras la carga se dejaron 1,1 segundos de calentamiento y se observaron 5,3 segundos con el reloj real por configuración. Se contaron los cuadros en los que el motor dibujó efectivamente el fondo. Se realizaron dos series, una antes del último ajuste de contraste del título en móvil y otra con la compilación final. Las columnas de JavaScript corresponden a la segunda serie y miden el tiempo dentro de la función que dibuja el cuadro.

| Vista en píxeles CSS | DPR del navegador | FPS iniciales | FPS finales | Mediana JS | Percentil 95 JS |
| --- | ---: | ---: | ---: | ---: | ---: |
| 390 × 844 | 3, limitado a 2 en el lienzo | 58,3 | 58,3 | 0,4 ms | 1,9 ms |
| 1 440 × 900 | 1 | 59,6 | 60,0 | 0,3 ms | 1,7 ms |
| 1 920 × 1 080 | 1 | 38,0 | 38,6 | 0,3 ms | 0,9 ms |

Estático y Desactivado tuvieron cero dibujos en las tres resoluciones tras el calentamiento. En Full HD, el motor llegó a limitarse a 30 FPS bajo carga en las dos series. El observador de rendimiento no registró tareas largas ni desplazamientos del contenido durante las nueve muestras de la segunda serie.

En una prueba adicional de 20,5 segundos por resolución se simuló el movimiento del cursor y un recorrido vertical de ida y vuelta. El fondo dibujó de media 57,4 FPS a 390 × 844 y 33,7 FPS en Full HD. En la prueba móvil se registraron dos tareas largas del hilo principal. El tiempo de dibujo en JavaScript se mantuvo en 1,8 ms o menos en el 95 % de los cuadros. La medición global de tareas largas no permite atribuir su origen al motor. El desplazamiento acumulado de diseño fue cero en ambas vistas. En las dos resoluciones se observó cómo el sistema redujo y después recuperó calidad.

Se repitió el mismo recorrido móvil durante 20,5 segundos con el fondo desactivado e interactivo, registrando también los cuadros largos del navegador. Las dos tareas largas no se reprodujeron en ninguno de los modos. En Interactivo se midieron 59,4 FPS, un percentil 95 de 1,4 ms en JavaScript y ningún dibujo por encima de 10 ms.

En la segunda serie breve se reinició Chromium para medir la vista móvil por un error de Playwright al cerrar la última sesión de escritorio. La medición móvil se completó en la nueva sesión.

La medición incluye la carga de un VPS compartido. Los tiempos de JavaScript excluyen parte del trabajo de rasterización y composición. La frecuencia efectiva, el consumo de batería y el coste en GPU pueden variar en equipos físicos. Los 60 FPS son el objetivo del nivel alto y medio.

### Ajustes durante la revisión

- Las primeras versiones aplicaban la opacidad al conjunto de capas. Al comparar composiciones se observó un coste alto a pantalla completa. El ajuste final concentra la atenuación en el velo, recorta el degradado del encabezado y mantiene una respuesta inmediata al arrastrar el control.
- Se reservó espacio para el texto de ayuda en pantallas estrechas para que el deslizador permanezca en su sitio al cambiar de modo.
- Se amplió la protección de la fecha del panel tras detectar una línea bajo el texto al 100 % de intensidad a 1 024 px. La posición se adapta al estado de la barra lateral.

## Verificación local

Se usó el código web compilado y se sustituyeron las respuestas de red por datos ficticios en el navegador. La validación no requiere credenciales reales ni acceso a la base de datos.

### Comandos y resultados

| Comprobación | Resultado |
| --- | --- |
| `pnpm --filter @ecoghost/web exec tsc --noEmit` | TypeScript estricto sin errores. |
| `pnpm --filter @ecoghost/web test` | 11 pruebas en `apps/web/tests/background.test.mjs`. Incluyen la adaptación de calidad, el límite a 60 FPS con refresco de 144 Hz y la recuperación del contexto. |
| `pnpm --filter @ecoghost/api test --runInBand` | 95 pruebas correctas en 13 suites. |
| `pnpm build` | Los tres paquetes compilan. Vite mantiene el aviso previo de tamaño de la entrada y de Análisis. |
| `pnpm lint` | Ejecutado en una copia del proyecto porque el comando de la API incluye `--fix`. Se detiene al no encontrar configuración de ESLint para la API. En la web el script existente ejecuta `echo lint`. |
| Biome 2.6.11, disponible en el entorno | `biome lint apps/web/src/components/background apps/web/tests --error-on-warnings` pasó. Al comparar todos los archivos web modificados con la versión anterior hubo cero errores y los mismos 143 avisos previos. |

La entrada de la web aumentó 5 695 bytes y el módulo diferido de Configuración aumentó 1 484 bytes. Se sumaron los archivos JavaScript y CSS comprimidos individualmente con gzip y se compararon con la compilación del commit `8460548`. No se añadieron dependencias.

### Prueba en navegador

Para repetir la revisión se puede usar `pnpm --filter @ecoghost/web preview` después de compilar y una sesión de prueba con datos ficticios. La demo independiente permite revisar la apariencia sin un servidor.

1. Abrir el panel, mover el cursor por los nodos y desplazar la página. Guardar `document.querySelector('[data-eco-background] canvas')` en una variable en la consola. Navegar entre Transacciones, Cuentas y Configuración y comprobar que sigue siendo el mismo elemento.
2. Probar los cuatro modos, las flechas del teclado y ambos extremos del deslizador. Recargar para comprobar la persistencia. El valor cero y Desactivado retiran el lienzo. Los temas claro, oscuro y del sistema deben cambiar el color de la red.
3. En las herramientas de desarrollo, emular movimiento reducido y colores forzados. Comprobar que al salir de la emulación vuelve el modo elegido. Abrir y cerrar un formulario y revisar el foco y la atenuación.
4. Cambiar de orientación y tamaño, contraer el menú y comparar los encabezados al 100 % de intensidad. Revisar también la visibilidad, el contraste y la interacción de la tabla y del gráfico.
5. Grabar el panel en la pestaña de rendimiento del navegador durante unos segundos y comprobar que el motor deja de solicitar cuadros al cambiar a Estático. Verificar la suspensión al ocultar la pestaña y la continuidad al volver.

Se utilizó Playwright con Chromium, WebKit y Firefox en el VPS. Se probaron el teclado, la navegación, la persistencia y el cambio de tema. También se simularon la pérdida y recuperación del contexto, la ausencia de Canvas 2D, el almacenamiento denegado y preferencias corruptas. Los cambios de tamaño entre 320 y 3 440 px mantuvieron un único contexto sin desbordamiento horizontal en el panel.

Con el modo interactivo activo se comprobaron en Chromium a 390 y 1 440 px la búsqueda, los filtros, la ordenación, la paginación, la exportación CSV, los formularios de transferencias y cambios, la edición y las operaciones de cuentas. Todas las escrituras de estas pruebas se interceptaron en el navegador. El velo volvió a su nivel inicial al cerrar tanto un formulario lateral como un diálogo.

### Legibilidad y estabilidad

Se midió el contraste de los encabezados al 100 % de intensidad en 34 combinaciones de ancho, sección y estado del menú por tema. Se cubrieron 11 anchos distintos entre 320 y 1 920 px. Se ocultó temporalmente el texto sin modificar su posición, se tomaron tres muestras del fondo bajo cada rectángulo y se comparó su luminancia con la del color de texto. Las relaciones mínimas fueron 12,45 a 1 para títulos y 6,23 a 1 para subtítulos. Son comprobaciones puntuales de los encabezados probados.

En Chromium se compararon el panel y el historial de la versión anterior con los modos Desactivado e Interactivo al 100 %, a 390 y 1 366 px en ambos temas. En cada tema coincidieron la posición y el tamaño de 183 elementos, incluidos títulos, botones, campos, tarjetas y filas. Al desactivar el fondo, las ocho regiones interiores comparadas coincidieron píxel por píxel con la referencia.

Con el fondo activo se observaron diferencias en el suavizado de los bordes de los caracteres frente a la referencia. Al comparar dos momentos de la animación separados por al menos 610 ms, con movimiento del cursor, las ocho regiones interiores se mantuvieron idénticas. La medición cubre las zonas visibles elegidas para la prueba.

### Material de revisión

En el VPS, `build/vistas/Eco-fondo.zip` reúne las capturas, la demo, este informe y los resultados de las mediciones. Estos archivos son materiales locales de revisión y quedan fuera del repositorio y de la compilación pública.

- Tras extraer el paquete, abrir `Capturas.html` para recorrer las 22 capturas. Las vistas de la red aislada se tomaron ocultando temporalmente el contenido en el navegador de pruebas.
- Abrir `Eco.html` para probar la animación sin conexión. La demo contiene Panel, Transacciones, Cuentas y los controles de Apariencia. Emplea datos ficticios y una política de contenido que bloquea las solicitudes externas. Los visores de archivos que no ejecutan JavaScript solo permiten consultar las capturas PNG.

La revisión se apoyó en las guías [Frontend Design](https://github.com/anthropics/skills/blob/main/skills/frontend-design/SKILL.md), [Web Interface Guidelines](https://github.com/vercel-labs/agent-skills/blob/main/skills/web-design-guidelines/SKILL.md) y [Webapp Testing](https://github.com/anthropics/skills/blob/main/skills/webapp-testing/SKILL.md).
