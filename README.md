# Web Downloader

Servicio Node.js que captura una página web con Chromium y genera un ZIP con el HTML, recursos HTTP(S) observados y un informe.

## Requisitos del servidor

- Node.js 22 o superior.
- Chromium instalado para Playwright.
- Un entorno de servidor persistente que permita ejecutar procesos Chromium y conexiones salientes.

## Ejecución

```bash
npm install
npx playwright install chromium
npm start
```

El servidor escucha en `0.0.0.0:$PORT` (por defecto 3000). La interfaz se sirve desde `public/index.html`.

## Despliegue

Configura el proyecto como servidor Node.js, no como sitio estático:
- Build/install: `npm install && npx playwright install chromium`
- Start: `npm start`
- Runtime: Node.js 22
- Port: la variable `PORT` que proporcione la plataforma.

Antes de considerarlo listo, comprueba en los logs que Chromium puede arrancar. Si la plataforma no permite instalar o ejecutar Chromium, este enfoque no funcionará en ese plan/entorno.

## Seguridad y límites

- Solo HTTP/HTTPS.
- Bloquea dominios locales y direcciones IP no públicas, también al interceptar solicitudes del navegador.
- Límite aproximado de 350 recursos, 80 MB totales y 20 MB por recurso.
- No captura páginas autenticadas, peticiones POST, DRM, canvas/WebGL ni iframes como documentos independientes.
- No debe exponerse sin límites de uso: una captura ejecuta un navegador y consume CPU/memoria.

## Health check

`GET /health` devuelve JSON con `ok: true`.
