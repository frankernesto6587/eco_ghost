# Evaluación de Codex personal para el bot de Eco

## Decisión posterior

El titular confirmó saldo promocional de API y eligió [una clave de OpenAI por organización](../asistente-financiero.md#configurar-openai-por-organización), gestionada por el propietario. El diseño de sesión personal que sigue queda como alternativa evaluada. La versión local usa la API con el bot existente.

## Resultado del 19 de diciembre de 2026

El VPS tiene Codex CLI 0.179.0. Se inició un proceso temporal de [Codex App Server](https://developers.openai.com/codex/app-server/) mediante entrada y salida estándar. El intercambio de inicialización y `account/read` sin renovar credenciales reconocieron una sesión de ChatGPT. Se cerró la prueba sin pedir una respuesta al modelo, transmitir mensajes de Telegram ni guardar credenciales en Eco.

Es viable explorar un cliente privado de Codex para el titular. La prueba solo acredita la autenticación local. No verifica que el plan cubra un servicio financiero permanente en Telegram ni que un modelo concreto transcriba las notas de voz que recibe el bot. El protocolo instalado admite entradas de audio. Faltan ensayos de compatibilidad, precisión, consumo y latencia con datos ficticios.

La [guía de automatización](https://developers.openai.com/codex/noninteractive/) documenta el uso de autenticación administrada por ChatGPT en entornos de confianza y la [guía de autenticación](https://developers.openai.com/codex/auth/) recomienda una clave de API para usos programáticos. El uso de Codex depende de los [límites del plan](https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan). Antes de activar un servicio desatendido hay que confirmar que el uso está cubierto por las [condiciones aplicables](https://openai.com/policies/terms-of-use/). No se contrató una API ni se habilitó el acceso del bot a la sesión.

## Diseño propuesto para una prueba personal

1. Eco recibe Telegram de forma continua con su webhook y su cola de PostgreSQL. Comprueba el remitente vinculado, una lista de acceso de un solo usuario, su organización, el destino, el consentimiento y la vigencia del mensaje. El primer ensayo se limita al chat directo. El resto de participantes nunca consume la sesión personal.
2. Para texto, iniciar un turno aislado solo cuando se necesite interpretar una petición. Usar un proceso con identidad del sistema, directorio y configuración propios, sin repositorio, terminal, red arbitraria, complementos, acceso a la base de datos ni herramientas de aprobación. Mantener las credenciales en el cliente oficial. Eco conserva el contexto autorizado de cada conversación. Verificar el aislamiento antes de enviar datos.
3. Para voz, probar primero notas sintéticas con cantidades y monedas conocidas. Si el modelo disponible no acepta el formato o falla al reconocer importes, mantener la transcripción independiente y pedir confirmación. No enviar el audio a otro proveedor sin consentimiento.
4. El intérprete solo propone intenciones y argumentos con esquema estricto. Eco valida las entidades y calcula los resultados. Muestra las consultas por privado. Confirmar un formulario crea una solicitud `PENDING`. La aprobación manual es una acción separada que exige permisos vigentes.
5. Acotar la cola, los tiempos de espera y el consumo. Si se agota la cuota o caduca la sesión, avisar al titular, conservar el borrador y esperar su intervención. No habilitar una API de pago de forma automática.

La implementación actual conserva sus adaptadores configurables de voz e interpretación. El chat directo es independiente de esta propuesta. Se mantiene el asistente apagado por defecto.
