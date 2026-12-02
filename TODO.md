# TODO

Tareas pendientes y en curso. Ver `CLAUDE.md` (§2) para el workflow.

## En curso

- Pase USD: renovación solo en los últimos días (sin pagar de más) y moneda ARS/USD a elección del usuario — en curso por @claude

## Pendiente

### v1 — cerrar el MVP

- Cargar las herramientas reales (videos + prompts) y sacar el seed de ejemplo de prod — pendiente — depende del panel admin

### Operación / producción

- En el panel de MP → Webhooks, tildar también el evento *Pagos* (para que los pases lleguen por webhook; sin eso se activan igual al volver del checkout) — pendiente (usuario)
- Probar el pase internacional con una compra real (región Internacional en /suscripcion): ver si MP cobró en USD o en ARS al oficial y que el plan quede activo 30 días — pendiente (usuario)
- Sacar las variables `LEMONSQUEEZY_*` de `.env.production` (ya no se leen) — pendiente (usuario)
- Probar el upgrade Oficial → Maestro contra MP real (suscribirse a Oficial, pasar a Maestro y verificar que el Oficial quede cancelado en MP) — pendiente (usuario)
- Activar la newsletter: cuenta en Resend, verificar `laforja.dev` (SPF/DKIM en Cloudflare), `RESEND_API_KEY` en `.env.production` — pendiente — depende de que `laforja.dev` resuelva; pasos en `docs/despliegue-vps.md` → Newsletter

### SEO y crecimiento

- Migrar a `laforja.dev`: falta `FRONTEND_URL` y redirect 301 del dominio viejo (después sacar `legacyHost` de `apps/web/astro.config.mjs`) — pendiente — tunnel, callback de Google, webhook de MP y `SITE_URL` del workflow Uptime ya configurados; ver `docs/despliegue-vps.md`

### v2 — Cursos (ver `docs/roadmap.md`)


### v3 — Comunidad

