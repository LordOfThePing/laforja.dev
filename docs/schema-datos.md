# Modelo de datos

v1 (herramientas + prompts) y v2 (cursos → módulos → lecciones, con progreso).

## Tablas v1

### `users`
| Campo | Tipo | Notas |
|---|---|---|
| `id` | uuid pk | |
| `email` | text unique | de Google |
| `name` | text | |
| `avatar_url` | text | |
| `google_id` | text unique | sub del token |
| `role` | enum | `user` / `admin`. Admin ve todo sin cupo y accede a `/admin` |
| `created_at` | timestamptz | |
| `subscription_status` | enum | `none` / `active` / `cancelled` / `paused` |
| `subscription_plan` | enum nullable | `basic` (Oficial, 3/mes) / `pro` (Maestro, ilimitado). `null` sin suscripción |
| `subscription_id` | text nullable | id de Preapproval de MP |
| `payment_provider` | enum nullable | `mercadopago` (suscripción mensual en pesos) / `mercadopago_pass` (pago único de 1 año, o los pases de 1 mes que quedaron; `subscription_id` = id del pago) / `lemonsqueezy` (histórico, test mode). `null` = nunca se suscribió |
| `ls_customer_id` | text nullable | histórico: Lemon Squeezy se dio de baja |
| `ls_subscription_id` | text nullable | histórico: Lemon Squeezy se dio de baja |
| `current_period_end` | timestamptz nullable | hasta cuándo tiene acceso |

### `tools`
| Campo | Tipo | Notas |
|---|---|---|
| `id` | uuid pk | |
| `slug` | text unique | para URLs |
| `title` | text | |
| `short_description` | text | público, para preview + SEO |
| `long_description` | text nullable | visible al desbloquear |
| `youtube_url` | text nullable | |
| `prompt_body` | text | el prompt en sí |
| `tier` | enum | `free` / `premium` |
| `category_id` | uuid fk → categories | |
| `tags` | text[] | |
| `duration_seconds` | int nullable | duración del video, para las cards |
| `cover_image_url` | text nullable | |
| `published_at` | timestamptz nullable | `null` o futura = no publicada |
| `created_at` | timestamptz | |

### `categories`
| Campo | Tipo | Notas |
|---|---|---|
| `id` | uuid pk | |
| `slug` | text unique | |
| `name` | text | |
| `description` | text | |
| `order` | int | orden en el nav |

### `unlocks`
Cada vez que un usuario abre una herramienta cuenta como unlock.

| Campo | Tipo | Notas |
|---|---|---|
| `id` | uuid pk | |
| `user_id` | uuid fk → users | |
| `tool_id` | uuid fk → tools | |
| `unlocked_at` | timestamptz | |
| `month_key` | text | `YYYY-MM`, para query rápida |

**Unique constraint** `(user_id, tool_id, month_key)` — desbloquear la misma herramienta 2 veces en el mismo mes no cuenta doble.

### `subscription_events`
Historial de webhooks de MP, pagos de pases (y correcciones del reconcile) para auditoría e idempotencia.

| Campo | Tipo | Notas |
|---|---|---|
| `id` | uuid pk | |
| `user_id` | uuid fk → users nullable | |
| `provider_event_id` | text unique | idempotencia. Prefijado: `mp:<id>`, `mp:pass:<payment id>:<estado>`, `ls:<sha256 del body>` (histórico), `reconcile:...` |
| `event_type` | text | |
| `payload` | jsonb | body crudo del webhook |
| `received_at` | timestamptz | |

### `plan_prices`
Precio mensual vigente de cada plan por moneda. Se edita en `/admin/precios`; afecta solo altas nuevas.

| Campo | Tipo | Notas |
|---|---|---|
| `plan` | enum `subscription_plan` | `basic` / `pro` |
| `period` | text | `month` (suscripción mensual, solo ARS) / `year` (pago único, ARS o USD) |
| `currency` | text | `ARS` / `USD`. Se venden `month/ARS`, `year/ARS` y `year/USD` |
| `amount` | integer | en centavos, > 0 |
| `updated_at` | timestamptz | |

**PK** `(plan, currency)`. La migración `0011` carga las cuatro filas.

## Tablas v2 (cursos)

### `courses`
| Campo | Tipo | Notas |
|---|---|---|
| `id` | uuid pk | |
| `slug` | text unique | |
| `title` | text | |
| `short_description` | text | para cards y SEO |
| `description` | text nullable | texto largo de la landing del curso |
| `cover_image_url` | text nullable | |
| `tier` | enum `tool_tier` | `free` / `premium` (mismo enum que `tools`) |
| `order` | int | orden en `/cursos` |
| `published_at` | timestamptz nullable | `null` o futura = no publicado |
| `created_at` | timestamptz | |

### `modules`
| Campo | Tipo | Notas |
|---|---|---|
| `id` | uuid pk | |
| `course_id` | uuid fk → courses | `on delete cascade` |
| `title` | text | |
| `description` | text nullable | |
| `order` | int | |

**Unique** `(id, course_id)`: solo existe para ser target de la FK compuesta de `lessons`.

### `lessons`
| Campo | Tipo | Notas |
|---|---|---|
| `id` | uuid pk | |
| `module_id` | uuid | |
| `course_id` | uuid | denormalizado; **FK compuesta** `(module_id, course_id)` → `modules(id, course_id)` garantiza que coincida con el del módulo |
| `slug` | text | **unique `(course_id, slug)`**: URLs `/cursos/:curso/:leccion` |
| `title` | text | |
| `youtube_url` | text nullable | |
| `content_md` | text nullable | |
| `duration_seconds` | int nullable | |
| `order` | int | dentro del módulo |
| `is_free_preview` | bool | abierta a todos aunque el curso sea premium |

### `progress`
| Campo | Tipo | Notas |
|---|---|---|
| `id` | uuid pk | |
| `user_id` | uuid fk → users | `on delete cascade` |
| `lesson_id` | uuid fk → lessons | `on delete cascade` |
| `seconds_watched` | int | solo sube (`greatest`) |
| `completed_at` | timestamptz nullable | primera vez que se completó |
| `updated_at` | timestamptz | |

**Unique** `(user_id, lesson_id)`.

### Acceso a cursos

Los cursos **no** usan el cupo de unlocks: la suscripción abre todo (roadmap v2).
Una lección se ve si el curso es `free`, si la lección es `is_free_preview`, o si el usuario
tiene suscripción vigente / es admin. El temario (títulos, duraciones) es siempre público.

## Tablas v3 (comunidad)

### `tool_comments`
Planos, sin respuestas anidadas.

| Campo | Tipo | Notas |
|---|---|---|
| `id` | uuid pk | |
| `tool_id` | uuid fk → tools | `on delete cascade` |
| `user_id` | uuid fk → users | `on delete cascade` |
| `body` | text | 1–2000 caracteres, recortado |
| `created_at` | timestamptz | |

**Índices** `(tool_id, created_at)` para leer por herramienta y `(created_at)` para la moderación.

**Acceso**: lee quien puede ver la herramienta (free, desbloqueada o con suscripción). Comenta
solo quien tiene suscripción vigente o es admin. Borra el autor o un admin. Al público se le
muestra el primer nombre + inicial del último apellido; el email solo aparece en `/admin/comentarios`.

### `collections`
Rutas de aprendizaje: una secuencia curada de herramientas y cursos que ya existen (`/rutas`).

| Campo | Tipo | Notas |
|---|---|---|
| `id` | uuid pk | |
| `slug` | text unique | URLs `/rutas/:slug` |
| `title` | text | |
| `short_description` | text | para cards y SEO |
| `description` | text nullable | para quién es y a dónde llega |
| `cover_image_url` | text nullable | |
| `order` | int | orden en `/rutas` |
| `published_at` | timestamptz nullable | `null` o futura = no publicada |
| `created_at` | timestamptz | |

### `collection_items`
| Campo | Tipo | Notas |
|---|---|---|
| `id` | uuid pk | |
| `collection_id` | uuid fk → collections | `on delete cascade` |
| `tool_id` | uuid fk → tools nullable | `on delete cascade` |
| `course_id` | uuid fk → courses nullable | `on delete cascade` |
| `note` | text nullable | por qué va este paso en la ruta |
| `order` | int | dentro de la ruta |

**Check** `num_nonnulls(tool_id, course_id) = 1`: cada paso es una herramienta o un curso.
**Unique** `(collection_id, tool_id)` y `(collection_id, course_id)`: no se repite un paso.

**Visibilidad**: los pasos cuya herramienta o curso no está publicado no se muestran, y una ruta
publicada sin ningún paso visible no aparece en `/rutas`. Cada paso respeta su propio acceso
(candado de la herramienta, tier del curso); el progreso de la ruta cuenta cursos terminados.

## Métricas

### `user_activity`
Un registro por usuario y mes en que usó el sitio logueado; es la base de la retención en
`/admin/metricas`. Se escribe al autenticar (una vez por mes y proceso, con cache en memoria).

| Campo | Tipo | Notas |
|---|---|---|
| `user_id` | uuid fk → users | `on delete cascade` |
| `month_key` | text | `YYYY-MM` en hora de Argentina, como `unlocks` |
| `first_seen_at` | timestamptz | |

**PK** `(user_id, month_key)`. La migración la completó hacia atrás con altas, desbloqueos y progreso.

### `newsletter_subscribers`
Independiente de `users`: se suscribe una dirección, tenga cuenta o no.

| Campo | Tipo | Notas |
|---|---|---|
| `id` | uuid pk | |
| `email` | text unique | en minúsculas |
| `status` | enum | `pending` / `confirmed` / `unsubscribed` |
| `token` | text unique | 64 hex; sirve para confirmar y para la baja. Se rota al volver a suscribirse |
| `created_at` | timestamptz | |
| `confirmed_at` | timestamptz nullable | primera confirmación |
| `unsubscribed_at` | timestamptz nullable | |

Solo reciben los `confirmed`. Un `unsubscribed` no se reactiva con el link viejo de confirmación.

### `newsletter_issues`
Historial de envíos (las pruebas no se guardan).

| Campo | Tipo | Notas |
|---|---|---|
| `id` | uuid pk | |
| `subject` | text | |
| `body` | text | texto plano; el HTML se arma al enviar |
| `recipient_count` | int | los que salieron de verdad (si Resend corta a mitad, menos que los confirmados) |
| `sent_by` | uuid fk → users nullable | `on delete set null` |
| `sent_at` | timestamptz | |

## Lógica de "2 gratis por mes"

**Insight importante**: no necesitamos cron. El reset mensual es automático porque `month_key` se deriva de la fecha actual.

```sql
-- ¿Puede el usuario X ver la herramienta Y?
SELECT
  CASE
    WHEN t.tier = 'free' THEN true
    WHEN u.subscription_status = 'active'
     AND (u.current_period_end IS NULL OR u.current_period_end > now())
     THEN true
    WHEN u.subscription_status = 'cancelled'
     AND u.current_period_end > now()
     THEN true
    WHEN (
      SELECT COUNT(DISTINCT tool_id)
      FROM unlocks
      WHERE user_id = u.id
        AND month_key = to_char(now() AT TIME ZONE 'America/Argentina/Buenos_Aires', 'YYYY-MM')
    ) < 2 THEN true
    ELSE false
  END AS can_view
FROM users u, tools t
WHERE u.id = $1 AND t.id = $2;
```

El cron que mencionamos originalmente **no es necesario** — el "cupo mensual" se calcula sobre el mes en curso vía `month_key`, y al cambiar el mes el conteo naturalmente vuelve a cero.
