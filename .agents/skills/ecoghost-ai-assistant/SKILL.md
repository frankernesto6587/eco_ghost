---
name: ecoghost-ai-assistant
description: Extender el asistente de Eco con proveedores, documentos, nuevas intenciones, consultas, simulaciones, conciliaciones, alertas y autoevaluación.
---

# Eco · ai-assistant

Desde apps/api/src/modules/assistant lee assistant.service.ts, orchestrator.ts, configuration.ts y los tests del módulo afectado.

- Para una operación amplía el registro capabilities.ts y los campos, extracción y evidencia de operations.ts. Reutiliza validación de los servicios de dominio antes de confirmar y de nuevo al ejecutar. Cada cambio de tipo necesita DTO, presentación, pruebas del par o deuda y regresiones de Aprobaciones.
- Mantén la evidencia de importes y entidades. Una sugerencia no completa automáticamente el dato. Conserva la identidad de input, lote y borrador y exige confirmar cambios. Procesa CSV de documentos.ts como datos no confiables. Ningún archivo crea movimientos por sí solo.
- OpenAI se configura por organización. Revisa openai.controller.ts, openai-credentials.ts, openai-models.ts y providers.ts. Solo OWNER gestiona el secreto por HTTPS. Nunca devolver ni registrar la clave, su cifrado o ASSISTANT_CREDENTIAL_KEY. Verifica versión y organización en cada solicitud. El dominio oficial y los identificadores eco.openai. están reservados. Prueba dos organizaciones, rotación simultánea, revocación y aislamiento en openai.postgres.spec.ts con tráfico simulado.
- Cualquier otro proveedor se declara mediante ASSISTANT_MODELS con URL del operador, precios, clave de entorno y etapa. Prueba reserva de presupuesto, límites, timeout, redirecciones bloqueadas, errores estructurados, consentimiento y modelo alternativo. Comprueba que el modelo solo devuelva propuestas.
- Las lecturas viven en queries y las conciliaciones en inspection. Revisa dirección físico menos registrado, moneda, permisos, tope combinatorio y evidencia. Las simulaciones no escriben asientos ni recalculan FIFO persistente. En alerts usa contexto independiente y clave de entrega única.
- El aprendizaje personal solo se guarda por confirmación. En insights.ts utiliza indicadores agregados y pruebas sintéticas versionadas. Nunca autoapliques sugerencias, skills, prompts, cambios de modelo o permisos. Mantén las instrucciones de desarrollo separadas del registro de herramientas ejecutables.

## Mantener una herramienta de lectura

- Revisa `read-catalog.ts`, `message-plan.ts`, `queries/semantic-plan.ts` y `queries/compose.ts`. El esquema `eco_intents_v4` acepta herramientas permitidas y citas literales del asunto, referencia, período y moneda. Limita cada cita a tres herramientas y el turno a seis pasos. El segundo plan es local. Verifica período, filtros y destino antes de leer importes. Prueba que las referencias del catálogo existen y que la lista de herramientas se carga antes de crear el esquema.
- Para comprobantes privados revisa `documents/conversation.ts`, `intent.ts`, `pdf-reader.ts` y `evidence.ts`. Separa `/importar` de la consulta local. Nunca envíes el PDF de consulta al modelo ni apruebes o edites el gasto desde el lector. Comprueba total, moneda, permisos, vigencia, versión y coincidencia única. Incluye pruebas con dos adjuntos, audio posterior, OCR, órdenes incrustadas, retención cero y `/olvidar`.
- Para una consulta nueva, registra el tipo y sus filtros en `queries/intent.ts` y `queries/reports.ts`. Revalida antes de ejecutar cada paso y antes de entregar por privado. Prueba aclaraciones y resultados parciales con señales diferentes de RESOLVED. Para conversiones usa el corte de lectura de `market-spend.ts` y comprueba equivalencia con Analítica, redondeo por gasto y falta de tasas.
- Revisa explícitamente si la consulta se puede guardar en `queries/recipe.ts`. Conserva únicamente filtros tipados y períodos, descarta importes y texto libre. Comprueba cambio de mes, acceso revocado, cambio de tema, eliminación de entidades y borrado del destino en PostgreSQL temporal.
- En `insights.ts` mantén las propuestas como artefactos para revisión humana. Usa casos sintéticos y actualiza la versión de las métricas al cambiar la interpretación. Prueba que aceptar una propuesta nunca altera prompts, permisos, archivos ni el catálogo en ejecución.
