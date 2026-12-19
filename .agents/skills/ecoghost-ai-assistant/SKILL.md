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
