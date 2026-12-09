# Web Downloader

Servicio Node.js que captura una página web con Chromium y genera un ZIP con el HTML, recursos HTTP(S) observados y un informe.

## Requisitos del servidor

- Node.js 22 o superior.
- Chromium instalado para Playwright y sus bibliotecas compartidas de Linux.
- Un entorno de servidor persistente que permita ejecutar procesos Chromium y conexiones salientes.

## Ejecución

```bash
npm install
npm run install-browser
npm start
```

El servidor escucha en `0.0.0.0:$PORT` (por defecto 3000). La interfaz se sirve desde `public/index.html`.

## Despliegue en Enzonic

- Runtime: Node.js 22.
- Install command: `npm install && npm run install-browser`.
- Build command y Output directory: vacíos.
- Mantén el proyecto en modo servidor Node.js/Express.

El archivo `nixpacks.toml` añade bibliotecas compartidas de Linux que Chromium necesita en tiempo de ejecución. Si el constructor de la plataforma no admite configuración Nixpacks, habrá que usar un runtime/imagen que incluya las dependencias de Chromium; instalar el navegador por sí solo no instala estas bibliotecas del sistema.

## Seguridad y límites

- Solo HTTP/HTTPS.
- Bloquea dominios locales y direcciones IP no públicas, también al interceptar solicitudes del navegador.
- Límite aproximado de 350 recursos, 80 MB totales y 20 MB por recurso.
- No captura páginas autenticadas, peticiones POST, DRM, canvas/WebGL ni iframes como documentos independientes.
- No debe exponerse sin límites de uso: una captura ejecuta un navegador y consume CPU/memoria.

## Health check

`GET /health` devuelve JSON con `ok: true`.
