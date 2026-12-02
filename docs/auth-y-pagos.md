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

### Planes y precios

Cada plan se vende de dos formas:

- **1 mes en pesos = suscripción mensual** (MP Preapproval, débito automático
  hasta que se cancele).
- **1 año en pesos o en dólares = pago único** (MP Checkout Pro, no se renueva
  solo: al vencer, el usuario vuelve a pagar o pasa al plan gratis).

Los pases de 1 mes vendidos antes de que volviera la
suscripción (2026-12-02) siguen hasta vencer; no se venden más.

- Los montos viven en `plan_prices` (`plan`, `period`, `currency`, en centavos)
  y se editan en **/admin/precios**. Se venden tres combinaciones por plan
  (`OFFERS` en `apps/api/src/lib/prices.ts`): `month/ARS`, `year/ARS`,
  `year/USD`. La migración `0014` creó el año en 10 meses (2 gratis); la web
  calcula el "N meses gratis" comparando el año con 12 meses en pesos.
- Cambiar un precio afecta solo las compras nuevas.
- La web pide `GET /api/prices` (público) para la home, `/suscripcion` y los
  términos.
- La elección (1 mes / 1 año y, en el año, pesos / dólares) la hace el usuario
  con los toggles de la home y `/suscripcion` (`?periodo=mes|anio&moneda=ars|usd`).
  El middleware la guarda en las cookies `lf_periodo` y `lf_moneda` por un año.
  Sin elección, `CF-IPCountry` decide la primera vista: fuera de AR, 1 año en
  USD; en AR, 1 mes en ARS.
- `users.payment_provider` es `mercadopago_pass` para los pagos únicos y
  `mercadopago` para las suscripciones viejas.

## MercadoPago Preapproval — suscripción mensual en pesos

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
  MP (`PUT /preapproval/:id`). Un pase no se cancela: no se renueva.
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

## Pago único (1 año) — Checkout Pro

Es como se vende el año (`apps/api/src/lib/pass.ts`). Dura `PERIOD_DAYS`: 365
días el año (30 los pases de 1 mes que quedaron). No se renueva solo. (Stripe no
acepta cuentas AR y Lemon Squeezy se descartó: no hay suscripciones en USD.)

### Creación

1. `/suscripcion` → `POST /api/subscription/create` con
   `{ "plan", "period": "month"|"year", "currency": "ARS"|"USD" }` (default
   1 mes en ARS). Una combinación que no se vende → `400 invalid_offer`.
2. Backend → `POST /checkout/preferences` con el monto de `plan_prices`,
   `external_reference = pass:<plan>:<period>:<userId>` (los viejos
   `pass:<plan>:<userId>` se leen como 1 mes) y `back_urls` a
   `/dashboard/gracias?pase=1`. Sin efectivo (`ticket`/`atm`) ni cuotas.
3. **Moneda**: ARS va directo. USD (solo el año) se intenta en USD. Las cuentas de MP de Argentina en general solo
   aceptan ARS en Checkout Pro: si MP responde 400, se cobra el equivalente en
   ARS al **dólar oficial (venta)** de `dolarapi.com` (cache de 1 h) y no se
   vuelve a intentar USD mientras el proceso viva. La tarjeta del exterior hace
   la conversión. La respuesta trae `charge: { currency, amount }`.

### Activación (idempotente, en dos caminos)

- **Vuelta del checkout**: `/dashboard/gracias?pase=1&payment_id=…` llama
  `POST /api/subscription/pass/confirm { paymentId }`. La API pide el pago a MP
  (`GET /v1/payments/:id`) y solo lo aplica si el `external_reference` es del
  usuario logueado.
- **Webhook** `POST /webhooks/mercadopago` con `type=payment` (hay que tener
  el evento **Pagos** tildado en el panel de MP): misma función.

`applyPassPayment` registra `subscription_events.provider_event_id =
mp:pass:<payment id>:<estado>` en la misma transacción que el update, así el
pago se aplica una sola vez aunque lleguen las dos cosas o MP mande varias
notificaciones.

| Situación | Efecto |
|---|---|
| `approved`, sin plan vigente | `active`, plan, `payment_provider = 'mercadopago_pass'`, `subscription_id = <payment id>`, `current_period_end = ahora + período` |
| `approved`, mismo plan, en los últimos 5 días | suma el período a `current_period_end` |
| `approved`, mismo plan, antes de la ventana (checkout abierto dos veces, pago tardío) | **reembolso total** (`POST /v1/payments/:id/refunds`), no suma días |
| `approved`, Oficial vigente → Maestro | Maestro desde ahora + período |
| `approved`, pase Maestro vigente → Oficial | reembolso total (`/create` ya lo rechaza) |
| `approved`, suscripción mensual vieja Oficial → Maestro | cancela la preapproval y aplica el pago |
| `approved`, otra suscripción recurrente vigente | reembolso total |
| `refunded` / `charged_back` del pase vigente | `cancelled`, `current_period_end = ahora` |
| otro estado, o `external_reference` sin `pass:` (cuotas de preapprovals) | se ignora |

- **Sin pagos por adelantado**: un pase solo se compra sin plan vigente, para
  pasar de Oficial a Maestro, o en los últimos `RENEW_WINDOW_DAYS` (5) días
  antes de que venza. `/create` responde `409 renewal_too_early` con
  `renewFrom` si es antes; `applyPassPayment` aplica la misma regla
  (`passEligibility`, con `FOR UPDATE`) y reembolsa lo que no corresponde. Como
  mucho, un usuario queda cubierto 35 días hacia adelante.
- El acceso usa la misma regla que el resto: `active` con
  `current_period_end` futuro. Un pase vencido sin renovar queda `active` con
  la fecha pasada y `hasAccess: false`: el usuario vuelve a Aprendiz solo.
- `POST /api/subscription/cancel` con un pase → `409 one_time_payment`.
- La reconciliación de preapprovals ignora a los usuarios con
  `payment_provider = 'mercadopago_pass'` (su `subscription_id` es un pago).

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
| `GET` | `/api/prices` | Público. `{ prices: { basic: { month: { ARS }, year: { ARS, USD } }, pro: … }, periodDays: { month, year }, renewWindowDays }`, montos en centavos |
| `POST` | `/api/subscription/create` | Requiere auth. `{ plan, period, currency }`. `month`/`ARS` (default): crea una preapproval y devuelve `{ initPoint, preapprovalId, plan, period }` (409 `already_subscribed` con plan vigente, salvo Oficial → Maestro). `year`/`ARS\|USD`: crea una preferencia de Checkout Pro y devuelve `{ initPoint, preferenceId, plan, period, charge }` |
| `POST` | `/api/subscription/pass/confirm` | Requiere auth. `{ paymentId }`: consulta el pago a MP y aplica el pase si es del usuario. `404 invalid_payment` si no |
| `POST` | `/api/subscription/cancel` | Requiere auth. Cancela la preapproval, conserva el período pago. Con un pase: `409 one_time_payment` |
| `POST` | `/webhooks/mercadopago` | Webhook de MP (firma `x-signature`, idempotente): suscripciones y pagos de pases |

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
| `GET` / `PUT` | `/api/admin/prices` | Precios vigentes / `{ prices: [{ plan, period: 'month' \| 'year', currency: 'ARS' \| 'USD', amount }] }` en centavos (entero > 0, solo las combinaciones de `OFFERS`) |

## Seguridad

- JWT expirable en 7 días, refresh en cada request
- Webhook MP: validar firma HMAC (header `x-signature`) contra `MP_WEBHOOK_SECRET`
- Idempotencia: el unique de `provider_event_id` impide procesar el mismo evento dos veces
- Auth opcional en endpoints públicos: sin header es anónimo, pero un token presente e inválido da `401` (para que el cliente renueve la sesión)
- `/api/tools/:slug/unlock` toma un lock sobre la fila del usuario (`SELECT … FOR UPDATE`) para que requests concurrentes no superen el cupo
- Rate limit en memoria (ventana fija; alcanza con una sola instancia de api), responde `429 {"error":"rate_limited"}` + `Retry-After`:
  - `POST /api/tools/:slug/unlock`: 10/min **por usuario** (después de validar el token)
  - `PUT /api/courses/:slug/lessons/:lesson/progress`: 60/min **por usuario** (el reproductor lo manda periódicamente)
  - `POST /webhooks/*`: 300/min **por IP**, antes de validar la firma. La IP sale de `cf-connecting-ip` → `x-real-ip` → `x-forwarded-for`; es confiable porque la api solo escucha en `127.0.0.1` detrás del proxy
