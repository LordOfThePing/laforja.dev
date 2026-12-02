# Autenticación y pagos

## Google OAuth

1. Usuario clickea "Ingresar con Google" en la web
2. Auth.js redirige a Google
3. Callback → Auth.js valida y guarda la sesión en su cookie
4. Para hablar con la API, la web firma **su propio** JWT (ver contrato abajo) —
   no reenvía el token interno de Auth.js, que por default es un JWE cifrado
5. El frontend envía ese JWT en `Authorization: Bearer` en cada request a la API
6. El backend valida el JWT con la misma `AUTH_SECRET` y hace `upsert` en
   `users` por `google_id` (la web no tiene acceso a la DB)

### Contrato del JWT web → API

- Algoritmo: `HS256`, firmado con `AUTH_SECRET`
- Claims obligatorios:
  - `sub` — el `sub` de Google (se guarda como `users.google_id`)
  - `email`
  - `aud` — siempre `"laforja-api"`
  - `exp` — obligatorio; tokens sin vencimiento se rechazan
- Claims opcionales: `name`, `picture` (→ `users.avatar_url`)
- Cualquier token inválido, vencido o incompleto → `401 {"error":"unauthorized"}`
- En cada request autenticado se actualizan `email`, `name` y `avatar_url`
  desde los claims

Para probar sin la web: `cd apps/api && bun run token:dev [email]` imprime un
token válido por 7 días firmado con el `AUTH_SECRET` del `.env`.

### Rol admin

`users.role` es `user` o `admin`. Un email listado en `ADMIN_EMAILS` (api, separados
por coma, sin importar mayúsculas) se promueve a `admin` en cada login; sacarlo de
la lista **no** lo degrada, eso se hace desde `/admin/usuarios`. Un admin:

- ve todas las herramientas premium sin gastar cupo (como el plan Maestro)
- accede a `/api/admin/*` y al panel `/admin` de la web
- no puede sacarse el rol a sí mismo (evita quedarse sin admins)

### Planes y cupo mensual

Hay tres niveles de acceso (`accessLevel` en `apps/api/src/lib/access.ts`):

| Nivel | Quién | Cupo mensual |
|---|---|---|
| `aprendiz` | Logueado sin suscripción vigente | 1 desbloqueo |
| `oficial` | Suscriptor con `subscription_plan = basic` | 3 desbloqueos |
| `maestro` | Admin o suscriptor `pro` | ilimitado |

`month_key` se calcula en hora de Argentina (`America/Argentina/Buenos_Aires`),
así el cupo se resetea a la medianoche local del día 1, no a la de UTC.

### Precios y providers

Cada plan tiene un precio en **ARS** (lo cobra MercadoPago, Argentina) y otro en
**USD** (lo cobra Lemon Squeezy, internacional). Los cuatro montos viven en la tabla
`plan_prices` (en centavos) y se editan en **/admin/precios**. Valores
iniciales (migración `0011`): Oficial $6.999 ARS / US$7, Maestro $19.999 ARS /
US$20.

- Cambiar un precio afecta **solo las altas nuevas**: las suscripciones
  existentes siguen cobrando el monto con el que se crearon (MP fija el monto en
  la preapproval y LS guarda el `custom_price` en la suscripción).
- El plan nunca se deduce del monto: MP lo reconoce por `reason` y LS por la
  variant (ver abajo). Así cambiar precios no rompe webhook ni reconcile.
- La web pide `GET /api/prices` (público) para la home, `/suscripcion` y los
  términos.
- `/suscripcion` tiene un toggle **Argentina / Internacional** (solo si Lemon
  Squeezy está configurado). La región sale de `?region=ar|intl`; si no viene, del
  header `CF-IPCountry` que agrega Cloudflare (fuera de AR → internacional).
- `users.payment_provider` dice por dónde paga cada suscriptor, y define a quién
  se le pide la cancelación.

## MercadoPago Preapproval — suscripción

### Creación

1. Usuario en `/suscripcion` elige **Oficial** o **Maestro** → "Continuar a MercadoPago"
2. El servidor de la web → `POST /api/subscription/create` con `{ "plan": "basic" | "pro", "provider": "mercadopago" }` (`provider` es opcional y por defecto es `mercadopago`)
3. Backend crea Preapproval con la API REST de MP (`POST /preapproval`, sin SDK):
   ```json
   {
     "reason": "La Forja — Suscripción Oficial",
     "auto_recurring": {
       "frequency": 1,
       "frequency_type": "months",
       "transaction_amount": 6999,
       "currency_id": "ARS"
     },
     "back_url": "<FRONTEND_URL>/dashboard/gracias",
     "payer_email": "<email del usuario>",
     "external_reference": "<user_id>",
     "status": "pending"
   }
   ```
   El `reason` es fijo por plan y el `transaction_amount` sale de `plan_prices`
   (ARS). El plan **no se guarda** al crear: el webhook lo deduce del `reason`
   (`planFromPreapproval` en `apps/api/src/routes/subscription.ts`) al pasar la
   preapproval a `authorized`. Las preapprovals anteriores a `plan_prices` se
   reconocen por los montos viejos (6999 / 19999). Al activar se marca
   `payment_provider = 'mercadopago'`.
4. Backend responde `{ initPoint, preapprovalId, plan }` (409 `already_subscribed` si
   ya tiene una suscripción activa; 400 `invalid_plan` si el plan no es `basic` ni `pro`)
5. Frontend redirige al usuario a `initPoint`
6. Usuario paga en MP
7. MP redirige a `back_url` con `preapproval_id`. `/dashboard/gracias` se
   refresca cada 5 s hasta que el webhook deja la suscripción en `active`

El backend **no** guarda nada al crear: el usuario queda vinculado recién cuando
llega el webhook `authorized`, vía `external_reference`.

### Webhook `POST /webhooks/mercadopago`

1. **Firma**: header `x-signature: ts=<ts>,v1=<hmac>`. Se recalcula
   HMAC-SHA256 (hex) con `MP_WEBHOOK_SECRET` sobre
   `id:<data.id>;request-id:<x-request-id>;ts:<ts>;` — `data.id` sale del
   **query string** (no del body) y en minúsculas. Firma inválida → `401`.
2. **Idempotencia**: `provider_event_id` = `mp:<id del body de la notificación>`. Si ya
   está en `subscription_events` → `200 {"status":"duplicate"}` sin procesar.
3. El backend **no confía en el body**: consulta el recurso a MP y actúa según
   el estado real. Si MP falla → `502` sin registrar el evento, y el reintento
   de MP lo vuelve a procesar.
4. Evento + cambio en `users` se guardan en la misma transacción.

| `type` | Qué consulta | Efecto |
|---|---|---|
| `subscription_preapproval` | `GET /preapproval/:id` | `authorized` → `active`, `subscription_id`, `current_period_end`. `paused` / `cancelled` → mismo estado, **solo si** es la `subscription_id` vigente del usuario (cancelar una preapproval vieja no pisa la nueva) |
| `subscription_authorized_payment` | `GET /authorized_payments/:id` + su preapproval | pago `approved` → `active` + renueva `current_period_end`. `rejected` → `paused` |
| otros | — | se guardan en `subscription_events` y se ignoran |

`current_period_end` = `next_payment_date` de la preapproval **+ 3 días de
gracia**: MP cobra ese día y el webhook llega después, así el suscriptor no
pierde acceso durante la renovación.

### Reconciliación con MP (por si se pierde un webhook)

Si un webhook no llega (MP agota los reintentos, la api estaba caída), el
estado local queda desfasado: en el peor caso, alguien que pagó nunca queda
vinculado, porque al crear la preapproval no se guarda nada. Para eso la api
corre `reconcileSubscriptions` (`apps/api/src/reconcile.ts`) cada
`RECONCILE_INTERVAL_HOURS` horas (default 6, `0` la apaga; la primera corrida
es un minuto después de arrancar):

1. `GET /preapproval/search?status=authorized` paginado. Cada una se vincula
   por `external_reference`; si un usuario tiene varias, gana la de
   `next_payment_date` más lejana
2. Usuarios `active` / `paused` cuya preapproval no apareció ahí →
   `GET /preapproval/:id` una por una (así se ven las que MP pausó o canceló).
   Si MP responde 404 se saltea ese usuario y se loguea
3. A cada una le aplica **las mismas reglas** que el webhook
   `subscription_preapproval` (tabla de arriba, `lib/preapproval.ts`). Solo
   escribe si el estado cambia, y deja un evento `reconciliation` en
   `subscription_events` con el antes y el después

Cualquier otro error de MP corta la corrida y se reintenta en la siguiente.
A mano, en el VPS: `make reconcile DRY=1` muestra qué cambiaría sin escribir;
`make reconcile` lo aplica.

### Upgrade Oficial → Maestro

Con una suscripción Oficial vigente, `POST /api/subscription/create` acepta
`plan: "pro"` (por cualquiera de los dos providers); cualquier otra combinación con
una suscripción activa sigue dando `409 already_subscribed`. No hay prorrateo: se
paga el Maestro completo y el Oficial se cancela.

Cuando el webhook (o la reconciliación) activa una suscripción con otro id que la
vigente del usuario, `lib/supersede.ts` decide:

- **Maestro que llega sobre un Oficial** → se aplica y se cancela el Oficial en su
  provider (MP `PUT /preapproval/:id` o LS `DELETE /v1/subscriptions/:id`, aunque
  sea de otro provider que el nuevo).
- **Oficial que llega sobre un Maestro** (webhook atrasado, checkout viejo pagado
  tarde) → no se aplica y se cancela el que llega.

La baja va **antes** de escribir en la base: si el provider falla, el webhook
responde `502` sin registrar el evento y el reintento vuelve a intentarla (la baja
es idempotente). El webhook de la baja vieja no toca al usuario porque ya no es su
suscripción vigente. En `make reconcile DRY=1` solo se decide, no se cancela nada.

### Cancelación

1. Usuario en `/dashboard` → "Cancelar suscripción" → "Sí, cancelar"
2. El servidor de la web → `POST /api/subscription/cancel` (409 `no_active_subscription` si
   no tiene una `active` o `paused`)
3. Backend → `PUT /preapproval/:id` con status `cancelled` y marca
   `subscription_status = 'cancelled'` en el acto (el webhook después confirma lo mismo)
4. Acceso premium se mantiene hasta `current_period_end`

### Errores de MP

Cualquier error de la API de MP en un endpoint se devuelve como
`502 {"error":"payment_provider_error"}`.

## Lemon Squeezy — suscripción internacional (USD)

Stripe no acepta cuentas de Argentina; Lemon Squeezy (LS) sí, y además es
**merchant of record**: vende en nombre de La Forja, calcula y cobra los
impuestos de cada país (IVA/VAT, sales tax) y paga a un banco argentino.

Opcional: se prende con las cinco variables `LEMONSQUEEZY_*`. Sin alguna,
`provider: "lemonsqueezy"` responde `503 provider_disabled`,
`/webhooks/lemonsqueezy` no se monta y la web no muestra el toggle. Sin SDK
(`apps/api/src/lib/lemonsqueezy.ts`, API JSON:API).

### Creación

1. `/suscripcion` en modo Internacional → `POST /api/subscription/create` con
   `{ "plan", "provider": "lemonsqueezy" }`
2. Backend → `POST /v1/checkouts` con:
   - la **variant** del plan (`LEMONSQUEEZY_VARIANT_BASIC` / `_PRO`): un
     producto de suscripción mensual con dos variants, creado a mano en LS
   - `custom_price` = monto USD de `plan_prices` (centavos). LS lo usa para la
     primera cuota **y todas las renovaciones**, así que el precio que figura en
     la variant no importa. El store tiene que estar en USD
   - `checkout_data.custom = { user_id, plan }`: vuelve en `meta.custom_data`
     de cada webhook
   - `redirect_url` = `/dashboard/gracias?provider=lemonsqueezy`
3. Responde `{ initPoint: <url del checkout>, checkoutId, plan, provider }`

### Webhook `POST /webhooks/lemonsqueezy`

1. **Firma**: header `X-Signature` = HMAC-SHA256 (hex) del raw body con
   `LEMONSQUEEZY_WEBHOOK_SECRET`. Inválida → `401`
2. **Idempotencia**: LS no manda id de evento; `provider_event_id` =
   `ls:<sha256 del body>` (los reintentos repiten el body)
3. Para los `subscription_*` se vuelve a pedir la suscripción a LS
   (`GET /v1/subscriptions/:id`), porque los webhooks pueden llegar
   desordenados. Si LS falla → `502` sin registrar el evento
4. Usuario: `meta.custom_data.user_id`. Plan: la variant de la suscripción
   (`custom_data.plan` solo si la variant no matchea)

| Estado en LS | Efecto |
|---|---|
| `active` / `on_trial` | `active`, `payment_provider = 'lemonsqueezy'`, `ls_subscription_id`, `ls_customer_id`, plan, `current_period_end = renews_at` |
| `cancelled` (canceló, período vigente) / `expired` | `cancelled`, `current_period_end = ends_at` |
| `past_due` / `unpaid` / `paused` | `paused` |

Eventos: `subscription_created`, `_updated`, `_cancelled`, `_resumed`,
`_expired`, `_paused`, `_unpaused`. Los `subscription_payment_*` y `order_*` se
guardan y se ignoran: cada cobro dispara además un `subscription_updated`.
Bajar/pausar solo toca al usuario si es su `ls_subscription_id` vigente.

### Reconciliación y cancelación

- `reconcileLemonSubscriptions` corre junto con la de MP: lista las
  suscripciones `active` del store y las vincula por `ls_subscription_id` o,
  si se perdió el primer webhook, por el **email** con el que se pagó (fuera
  del webhook no hay `custom_data`). Después consulta una por una las de
  usuarios `active` / `paused` con `payment_provider = 'lemonsqueezy'` que no
  aparecieron.
- Cancelar con `payment_provider = 'lemonsqueezy'` → `DELETE /v1/subscriptions/:id`:
  LS la pasa a `cancelled` y el acceso sigue hasta `ends_at`, igual que MP.

## Endpoints de la API

| Método | Path | Descripción |
|---|---|---|
| `GET` | `/api/me` | Perfil + estado de suscripción (`hasAccess`) + unlocks del mes (`used`, `remaining`, `tools`). Requiere auth |
| `GET` | `/api/tools` | Lista pública con `isLocked`. Auth opcional: con token, `isLocked` refleja suscripción + unlocks del mes |
| `GET` | `/api/tools/:slug` | Detalle. Auth opcional. Si está bloqueada para quien pide, devuelve solo el preview con `isLocked: true` (sirve para SEO); 404 si no existe o no está publicada |
| `POST` | `/api/tools/:slug/unlock` | Requiere auth. `201` si consumió cupo, `200` si ya tenía acceso (free, suscriptor o ya desbloqueada este mes), `403 quota_exceeded` si no le queda cupo. Devuelve la herramienta completa + `unlocks` (`used`, `remaining`, `limit`) |
| `GET` | `/api/courses` | Cursos publicados con `moduleCount`, `lessonCount`, `durationSeconds`. Auth opcional: con token suma `progress` (`completed` / `total`) |
| `GET` | `/api/courses/:slug` | Temario público (módulos → lecciones con `isLocked`, sin video ni contenido). Con token, progreso por lección y del curso |
| `GET` | `/api/courses/:slug/lessons/:lesson` | Lección con `prev` / `next` (cruzan módulos). Si está bloqueada, sin `youtubeUrl` ni `contentMd` e `isLocked: true` |
| `PUT` | `/api/courses/:slug/lessons/:lesson/progress` | Requiere auth y acceso a la lección (si no, `403 subscription_required`). Body `{ secondsWatched?, completed? }`; los segundos nunca bajan y `completed_at` guarda la primera vez; `completed: false` lo borra |
| `POST` | `/api/courses/:slug/certificate` | Requiere auth. Emite el certificado si completó **todas** las lecciones (`201`); si ya lo tenía devuelve el mismo (`200`). `409 not_completed` con `completed` / `total`, o `409 name_required` si la cuenta no tiene nombre. Nombre y título se guardan como snapshot: el certificado no cambia aunque el curso sí |
| `GET` | `/api/certificates/:id` | Público (es el link que se comparte): `recipientName`, `courseTitle`, `courseSlug`, `issuedAt`, `verifyUrl` |
| `GET` | `/api/certificates/:id/pdf` | Público. A4 apaisado con Instrument Serif embebida (`apps/api/src/assets/fonts`, OFL). La web lo sirve en `/certificados/:id.pdf` |
| `GET` | `/api/prices` | Público. `{ prices: { basic: { ARS, USD }, pro: { ARS, USD } }, providers: { mercadopago, lemonsqueezy } }`, montos en centavos |
| `POST` | `/api/subscription/create` | Requiere auth. `{ plan, provider? }`. MP: crea Preapproval, devuelve `{ initPoint, preapprovalId }`. Lemon Squeezy: crea un checkout, devuelve `{ initPoint, checkoutId }` |
| `POST` | `/api/subscription/cancel` | Requiere auth. Cancela en el provider del usuario, conserva el período pago |
| `POST` | `/webhooks/mercadopago` | Webhook de MP (firma `x-signature`, idempotente) |
| `POST` | `/webhooks/lemonsqueezy` | Webhook de Lemon Squeezy (firma `X-Signature`, idempotente). Solo si LS está configurado |

### Admin (`/api/admin/*`)

Requieren auth + `role = admin`; si no, `404` (no se anuncia que existen).
Input inválido → `400 {"error":"invalid_input","field":...}`; slug repetido → `409 slug_taken`.

| Método | Path | Descripción |
|---|---|---|
| `GET` | `/api/admin/stats` | Usuarios, suscriptores activos, unlocks del mes, herramientas (total / publicadas) |
| `GET` | `/api/admin/tools` | Todas, incluidas las no publicadas |
| `GET` / `PATCH` / `DELETE` | `/api/admin/tools/:id` | Detalle / edición parcial / baja |
| `POST` | `/api/admin/tools` | Alta. `publishedAt: null` = borrador |
| `GET` / `POST` | `/api/admin/categories` | Lista (con `toolCount`) / alta |
| `PATCH` / `DELETE` | `/api/admin/categories/:id` | Edición / baja (`409 category_in_use` si tiene herramientas) |
| `GET` | `/api/admin/users` | Últimos 200 usuarios |
| `PATCH` | `/api/admin/users/:id` | `{ role }`. `409 cannot_demote_self` sobre uno mismo |
| `GET` / `PUT` | `/api/admin/prices` | Precios vigentes / `{ prices: [{ plan, currency: 'ARS' \| 'USD', amount }] }` en centavos (entero > 0) |

## Seguridad

- JWT expirable en 7 días, refresh en cada request
- Webhook MP: validar firma HMAC (header `x-signature`) contra `MP_WEBHOOK_SECRET`
- Webhook Lemon Squeezy: validar firma HMAC (header `X-Signature`) contra `LEMONSQUEEZY_WEBHOOK_SECRET`
- Idempotencia: el unique de `provider_event_id` impide procesar el mismo evento dos veces
- Auth opcional en endpoints públicos: sin header es anónimo, pero un token presente e inválido da `401` (para que el cliente renueve la sesión)
- `/api/tools/:slug/unlock` toma un lock sobre la fila del usuario (`SELECT … FOR UPDATE`) para que requests concurrentes no superen el cupo
- Rate limit en memoria (ventana fija; alcanza con una sola instancia de api), responde `429 {"error":"rate_limited"}` + `Retry-After`:
  - `POST /api/tools/:slug/unlock`: 10/min **por usuario** (después de validar el token)
  - `PUT /api/courses/:slug/lessons/:lesson/progress`: 60/min **por usuario** (el reproductor lo manda periódicamente)
  - `POST /webhooks/*` (MP y Lemon Squeezy): 300/min **por IP**, antes de validar la firma. La IP sale de `cf-connecting-ip` → `x-real-ip` → `x-forwarded-for`; es confiable porque la api solo escucha en `127.0.0.1` detrás del proxy
