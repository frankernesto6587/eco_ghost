---
name: ecoghost-testing
description: Verificar localmente el asistente de Eco, los contratos de Aprobaciones y los clientes web y Android con pruebas de regresión, integración y concurrencia.
---

# Eco · testing

Usa Node 20 o posterior, pnpm del repositorio, Prisma y PostgreSQL de pruebas. El trabajo activo es la web en PC y navegador móvil. Android está en pausa por decisión de Frank. Consulta docs/plans/android-asistente-pendiente.md y espera a que Frank lo retome antes de editar o compilar el cliente nativo. Ejecuta en este orden desde la raíz.

1. pnpm --filter @ecoghost/shared build y en apps/api ejecuta pnpm exec prisma generate --schema src/prisma/schema.prisma.
2. Usa un PostgreSQL temporal vacío en localhost cuyo nombre termine en _test, exclusivo para este proceso. Aplica prisma migrate deploy --schema src/prisma/schema.prisma con DATABASE_URL apuntando solo allí. Nunca uses la conexión del servicio real. Define ECO_TEST_DATABASE_URL con la misma URL, RATES_SYNC=off y ejecuta pnpm exec jest --runInBand. Sin la variable se omiten casos reales de PostgreSQL.
3. Ejecuta pnpm --filter @ecoghost/api build, pnpm --filter @ecoghost/web test y pnpm --filter @ecoghost/web build. Con Playwright y Chromium disponibles, ejecuta node apps/web/scripts/check-asistente.cjs después de compilar la web. Verifica pérdida de permisos, cambios de organización, reintentos de sesión y solicitudes sin cambios.
4. Prueba audio mixto, reinicio, dos mensajes seguidos, enlace revocado, ventanas horarias, confirmación separada de aprobación, revisión simultánea, duplicados de entrega, informes privados y consultas consecutivas. Comprueba saldos y filas de la base. No interpretes una simulación de red como verificación de Telegram o de un modelo real.
5. Verifica visualmente la web en PC y navegador móvil con datos ficticios. Para comparar modelos de voz locales usa apps/api/scripts/check-asistente-voz.mjs según docs/asistente-financiero.md. Registra versiones, fallos y omisiones en el informe. No publiques en producción al ejecutar estas comprobaciones.
