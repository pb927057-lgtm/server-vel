# VEL 0.1 — Servidor Relay WebSocket (`server-vel`)

Repositorio independiente del servidor Relay WebSocket (`relay-server.ts`) conectado a **Render**.

## Arquitectura del Relay en VEL
- Transporte directo de teléfono a teléfono en memoria RAM (sin guardar fotos, videos, notas ni archivos en la nube o en disco).
- Verifica **Firebase ID Tokens** y consulta las colecciones de Firestore (`dispositivos`, `vinculaciones`, `autorizaciones` y `suscriptores/{uid}`).
- Evalúa vigencia mensual de suscripciones en `suscriptores/{uid}`: bloquea temporalmente con `SUBSCRIPTION_EXPIRED` si la suscripción venció y reactiva automáticamente al renovar sin perder el emparejamiento ni las copias locales.

---

## Configuración en Render (Web Service)
- **Build Command:** `npm install`
- **Start Command:** `npm start` (equivalente a `npm run relay:start`). Ambos ejecutan `tsx relay-server.ts` desde la raíz del repositorio.
- **Health Check Path:** `/health`. El estado `UP` confirma que el proceso HTTP está activo y que el servidor detecta la configuración de Firebase Admin; no constituye por sí solo una prueba de lectura/escritura en Firestore.

---

## Variables de entorno requeridas en Render

| Variable | Obligatoria | Descripción |
|---|---|---|
| `FIREBASE_PROJECT_ID` | Sí | `proyecto-vel` |
| `FIREBASE_SERVICE_ACCOUNT` | Sí | JSON completo (o en Base64) de la cuenta de servicio Firebase Admin SDK *(alternativamente `FIREBASE_CLIENT_EMAIL` y `FIREBASE_PRIVATE_KEY`)* |
| `RELAY_ALLOWED_ORIGINS` | Recomendada | Orígenes HTTPS permitidos separados por coma (por defecto en Render admite `https://vel-core-cloudflare-01.pb927057.workers.dev`) |
| `PORT` / `RELAY_PORT` | Automática / Opcional | Render inyecta `PORT` automáticamente |

---

## Comandos locales de verificación
- Instalar dependencias: `npm install`
- Verificar el frontend: `npm run build`
- Verificar tipos: `npm run lint`
- Ejecutar pruebas automatizadas del Relay: `npm test` (`tsx test-relay.ts`)
- Iniciar servidor Relay: `npm run relay:start`
