# TODO

Tareas pendientes y en curso. Ver `CLAUDE.md` (§2) para el workflow.

## En curso

- Volver a ofrecer la suscripción mensual a quien paga en ARS (1 año sigue como pago único ARS/USD) — en curso por @claude

## Pendiente

### v1 — cerrar el MVP

- Cargar las herramientas reales (videos + prompts) y sacar el seed de ejemplo de prod — pendiente — depende del panel admin

### Operación / producción

- En el panel de MP → Webhooks, tildar también el evento *Pagos* (para que los pases lleguen por webhook; sin eso se activan igual al volver del checkout) — pendiente (usuario)
- Probar una compra real de 1 mes (ARS) y de 1 año en USD: ver si MP cobró el año en USD o en ARS al oficial y que el plan quede activo el período correcto — pendiente (usuario)
- Sacar las variables `LEMONSQUEEZY_*` de `.env.production` (ya no se leen) — pendiente (usuario)
- Probar el upgrade Oficial → Maestro contra MP real (suscribirse a Oficial, pasar a Maestro y verificar que el Oficial quede cancelado en MP) — pendiente (usuario)
- Activar la newsletter: cuenta en Resend, verificar `laforja.dev` (SPF/DKIM en Cloudflare), `RESEND_API_KEY` en `.env.production` — pendiente — depende de que `laforja.dev` resuelva; pasos en `docs/despliegue-vps.md` → Newsletter

### SEO y crecimiento

- Migrar a `laforja.dev`: falta `FRONTEND_URL` y redirect 301 del dominio viejo (después sacar `legacyHost` de `apps/web/astro.config.mjs`) — pendiente — tunnel, callback de Google, webhook de MP y `SITE_URL` del workflow Uptime ya configurados; ver `docs/despliegue-vps.md`

### v2 — Cursos (ver `docs/roadmap.md`)


### v3 — Comunidad

