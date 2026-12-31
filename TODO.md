# TODO

Tareas pendientes y en curso. Ver `CLAUDE.md` (§2) para el workflow.

## En curso

- Páginas de la serie de reels en pixel art de @drito.ia (una por reel, vía MCP, empieza con `oficina-de-agentes`) — en curso por @claude — cada una con `promptBody` y su link corto en flynnpedroa.engineer/links/<slug>

## Pendiente

### v1 — cerrar el MVP

- Cargar las herramientas reales (videos + prompts) y sacar el seed de ejemplo de prod — pendiente — depende del panel admin

### Operación / producción

- **Docker aislado por usuario en el VPS 91.98.23.236** (pedido por el user, 2026-12-02; la misma tarea está en los TODO de crm, laforja.dev, poligiros, vueltoAppEmpresas y vueltoApp: coordinar, es una sola migración). Hoy los usuarios `deploy-crm`, `deploy-laforja`, `deploy-poligiros` y `deploy-vueltoAppEmpresas` están en el grupo `docker` y comparten el daemon de root (`/var/run/docker.sock`, 23 contenedores), lo que equivale a root: cualquiera ve, para o hace `exec` en los contenedores de los otros proyectos, lee sus secretos con `docker inspect` y monta cualquier carpeta del host (claves age, `.env`, bases). Además laforja corre desde `/opt/laforja` y vueltoApp y n8n desde `/root`. Plan: Docker rootless por usuario (`uidmap` + `dockerd-rootless-setuptool.sh`, `loginctl enable-linger`, `DOCKER_HOST` a su socket), migrar cada stack de compose con sus volúmenes, pasar los stacks de `/root` y `/opt` a un usuario propio y sacar a todos del grupo `docker`. Necesita root y downtime por proyecto; después, rotar los secretos que estuvieron expuestos.
- En el panel de MP → Webhooks, tildar también el evento *Pagos* (para que los pases lleguen por webhook; sin eso se activan igual al volver del checkout) — pendiente (usuario)
- Probar una suscripción mensual real en ARS y una compra de 1 año en USD: ver si MP cobró el año en USD o en ARS al oficial y que el plan quede activo el período correcto — pendiente (usuario)
- Sacar las variables `LEMONSQUEEZY_*` de `.env.production` (ya no se leen) — pendiente (usuario)
- Probar el upgrade Oficial → Maestro contra MP real (suscribirse a Oficial, pasar a Maestro y verificar que el Oficial quede cancelado en MP) — pendiente (usuario)
- Activar la newsletter: cuenta en Resend, verificar `laforja.dev` (SPF/DKIM en Cloudflare), `RESEND_API_KEY` en `.env.production` — pendiente — depende de que `laforja.dev` resuelva; pasos en `docs/despliegue-vps.md` → Newsletter

### SEO y crecimiento

- Migrar a `laforja.dev`: falta `FRONTEND_URL` y redirect 301 del dominio viejo (después sacar `legacyHost` de `apps/web/astro.config.mjs`) — pendiente — tunnel, callback de Google, webhook de MP y `SITE_URL` del workflow Uptime ya configurados; ver `docs/despliegue-vps.md`

### v2 — Cursos (ver `docs/roadmap.md`)


### v3 — Comunidad
