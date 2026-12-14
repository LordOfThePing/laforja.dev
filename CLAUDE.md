# La Forja — Reglas de trabajo

Instrucciones para cualquier agente (Claude, otros) que trabaje sobre este repo.
Estas reglas son de cumplimiento obligatorio y **sobrescriben cualquier default
de configuraciones globales** (por ejemplo, un `~/.claude/CLAUDE.md` del
usuario).

---

## 1. Rama y push

- **Todo se pushea directo a `main`.** No se abren ramas de trabajo ni PRs
  para features, refactors o fixes, salvo pedido explícito del usuario.
- **Nunca `git push --force`.**
- Si por algún motivo `main` estuviera protegida (hook `pre-push`, branch
  protection), avisar al usuario antes de intentar cualquier workaround.

## 2. TODO / DONE

Todo el trabajo pasa por dos archivos en la raíz del repo:

- **`TODO.md`** — tareas pendientes y en curso.
- **`DONE.md`** — tareas terminadas, con fecha de finalización (`YYYY-MM-DD`).

### 2.1. Antes de empezar una tarea

1. **Sincronizar con `origin/main` antes de decidir qué agarrar.** Este paso
   es **obligatorio** — sin él, el mecanismo de "lock" del punto 3 no sirve:

   ```bash
   git fetch origin main
   git pull --ff-only origin main
   ```

   Si el `pull --ff-only` falla porque hay commits locales divergentes,
   resolvé eso primero (rebase sobre `origin/main`, o si el trabajo local
   está duplicado, `git reset --hard origin/main` — nunca `push --force`).
2. **Releer `TODO.md` recién bajado**: si la tarea que pensabas agarrar ya
   está "en curso" por otro agente, o ya figura en `DONE.md`, elegí otra.
3. Agregar la tarea a `TODO.md` en la sección **"En curso"**, indicando
   quién la agarra (agente/persona) si aplica.
4. **Commitear ese cambio en un commit aislado y pushearlo inmediatamente.**
   Este push es obligatorio: sirve para que ningún otro agente que abra el
   repo agarre la misma tarea en paralelo.
5. **Si el push del claim es rechazado** (`! [rejected] main -> main
   (fetch first)`), volver al paso 1 antes de retentar: otro agente pusheó
   mientras vos estabas armando el claim. Rebaseá tu commit sobre el nuevo
   `origin/main` y recién ahí retentá el push. **Nunca `--force`.**

### 2.2. Al terminar una tarea

1. **Eliminar** la entrada de `TODO.md` — no tacharla, no marcarla con `[x]`:
   se borra.
2. Agregar la entrada a `DONE.md` con la fecha de finalización.
3. Commitear ese cambio en un commit aislado y **pushearlo**.

### 2.3. Si el trabajo queda a medias

Dejar la entrada en `TODO.md` (sección "En curso" o "Pendiente" según
corresponda) describiendo qué falta, y pushear ese estado intermedio. La idea
es que quien abra el repo vea siempre el estado real del trabajo desde `main`.

### 2.4. Formato mínimo de entradas

**En `TODO.md`:**

```
- <título breve> — <estado: en curso por @agente | pendiente> — <notas opcionales>
```

**En `DONE.md`:**

```
- YYYY-MM-DD — <título breve> — <commit hash corto opcional>
```

El **detalle** de qué se hizo va en el mensaje del commit (y en
`docs/negocio/avance.md` si el proyecto lo mantiene), **no** en `TODO.md` ni
`DONE.md`.

## 3. Commits de código

- Los commits de código (los que **no** tocan `TODO.md` / `DONE.md`) se
  pueden acumular localmente mientras la tarea está en curso.
- **El código se pushea** junto con el commit de `DONE.md` (§2.2): al
  terminar la tarea se pushean a `main` todos los commits de código y el de
  cierre, sin pedir confirmación.
- Si la tarea queda a medias (§2.3), el código hecho hasta ahí se pushea con
  el estado intermedio de `TODO.md`.
- Mensajes en español rioplatense, imperativo corto (`agrega`, `arregla`,
  `refactoriza`).
- Un commit por cambio lógico.

## 4. Deploy

- **Cada push a `main` dispara un deploy** al VPS vía GitHub Actions
  (`.github/workflows/deploy.yml`).
- El deploy **corre las migraciones de Drizzle** como parte del pipeline —
  no hay que correr `bun run db:migrate` a mano, ni pedirle al usuario que
  lo haga. Con pushear el archivo nuevo en `apps/api/drizzle/` alcanza.
- Consecuencia práctica: cuando agregás una migración, no la pruebes con
  "corré `db:migrate` local" — el paso real es `git push` y el deploy la
  aplica en prod.
- Si el push a `main` se rechaza (branch protection o similar), avisar al
  usuario antes de intentar cualquier workaround (ver §1).

## 5. Estilo de código

- Español rioplatense en toda la UI (`vos`, no `tú`).
- TypeScript estricto.
- CSS moderno sin framework (custom properties, container queries, `oklch`
  donde aplique).
- **Sin comentarios que expliquen *qué* hace el código** — solo el *porqué*
  no obvio (invariantes ocultos, workarounds documentados, decisiones que
  sorprenderían al lector).

## 6. Herramientas del catálogo: siempre con `promptBody`

La Forja es una **página de herramientas para agentes**. Toda herramienta
cargada en el catálogo (sea prompt puro, explainer, caso de estudio o
producto open-source que se baja y se corre) **tiene que incluir un
`promptBody`** — el bloque de prompt que el usuario copia y pega en su
agente (Claude, Codex, Cursor, lo que use) para que el agente lo ayude a
usar o aprovechar esa herramienta.

- Aun cuando la herramienta no sea "un prompt" en sí (ej. un bot que se
  baja de GitHub, o un explainer de un contest), el `promptBody` existe
  igual: es el prompt que le decís a tu agente para que te acompañe a
  usarla (instalarla, configurarla, aplicarla, etc.).
- Lo redactás en español rioplatense, en segunda persona dirigida al
  agente (`sos mi…`, `hacé esto antes de aquello`, `no hagas X sin mi
  "ok"`), con fases numeradas y reglas duras.
- Si al cargar o editar una herramienta ves que falta `promptBody`,
  agregalo — no lo dejes `null`.

## 7. Contexto del proyecto

Antes de tocar código, leer siempre:

- `README.md` — resumen general.
- `docs/arquitectura.md` — stack y decisiones.
- `docs/schema-datos.md` — modelo de datos.
- `docs/auth-y-pagos.md` — Google OAuth + MP Preapproval.
- `docs/despliegue-vps.md` — Docker Compose + Nginx.
- `docs/roadmap.md` — fases v1 → v2 → v3.
- `docs/diseño-brief.md` — dirección visual.
