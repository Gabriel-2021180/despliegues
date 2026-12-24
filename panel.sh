#!/usr/bin/env bash
# Pasos del panel de despliegues. Este repositorio es PÚBLICO: aquí solo se escriben
# nombres de proyecto, versiones y resultados. Nunca código, mensajes de cambios ni claves.
# Un build se nombra "proyecto-versión", por ejemplo api-v1.2.1.
set -euo pipefail

error() { echo "::error::$*"; exit 1; }
resumen() { echo "$*"; echo "$*" >> "${GITHUB_STEP_SUMMARY:-/dev/null}"; }
salida() { echo "$1=$2" >> "$GITHUB_OUTPUT"; }
api() { gh api "$@" 2>/dev/null; }
WEB=https://resto-admin.restoadmin.workers.dev
PROYECTOS="base api web app"

proyecto() { # repositorio, pipeline deploy y de dónde se lee la versión publicada
  case "$1" in
    base) REPO=restaurant-db;   PIPELINE=deploy.yml;   SALUD=$WEB/api/v1/health/db; CAMPO=.dbVersion ;;
    api)  REPO=restaurantapi;   PIPELINE=publicar.yml; SALUD=$WEB/api/v1/health/db; CAMPO=.version ;;
    web)  REPO=restaurantfront; PIPELINE=publicar.yml; SALUD=$WEB/version.json;     CAMPO=.version ;;
    app)  REPO=Restoadmin_App;  PIPELINE=publicar.yml; SALUD=$WEB/app/version.json; CAMPO=.version ;;
    *) error "Elige un build en 'Use workflow from' > Tags, por ejemplo api-v1.2.1." ;;
  esac
  REPO="$GITHUB_REPOSITORY_OWNER/$REPO"
}
separar() { # BUILD=api-v1.2.1 -> PROYECTO y VERSION
  PROYECTO="${BUILD%%-*}"; VERSION="${BUILD#*-}"
  proyecto "$PROYECTO"
  [[ "$VERSION" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(\+[0-9]+)?$ ]] || error "Build no válido. Ejemplo: api-v1.2.1"
}
publicada() { curl -fsS -m 30 "$SALUD" 2>/dev/null | jq -r "$CAMPO // empty" 2>/dev/null || true; }
con_token() {
  [ -n "${GH_TOKEN:-}" ] || error "Falta el secreto TOKEN_DESPLIEGUES en Settings > Secrets and variables > Actions."
}

preparar() {
  local sha origen run etapas='[]' hay
  con_token
  api "repos/$REPO" --jq .name > /dev/null || error "El token no entra a este proyecto: venció o le falta permiso."
  sha="$(api "repos/$REPO/commits/tags%2F${VERSION/+/%2B}" --jq .sha)" || error "No existe el build $BUILD."
  hay="$(publicada)"
  if [ "$PROYECTO" = base ] && [ -n "$hay" ] && [ "$(printf '%s\n' "$hay" "${VERSION#v}" | sort -V | tail -1)" != "${VERSION#v}" ]; then
    error "La base está en $hay y no vuelve atrás: se perderían datos. Se corrige con un build nuevo."
  fi
  # Etapas que superó al construirse. Los builds de antes de este panel no las tienen.
  for origen in "$sha" "$(api "repos/$REPO/commits/$sha" --jq '.parents[0].sha // empty')"; do
    [ -n "$origen" ] || continue
    run="$(api "repos/$REPO/actions/workflows/build.yml/runs?branch=develop&head_sha=$origen&per_page=1" --jq '.workflow_runs[0].id // empty' || true)"
    [ -z "$run" ] || { etapas="$(api "repos/$REPO/actions/runs/$run/jobs?per_page=50" --jq '[.jobs[] | select(.conclusion == "success" and (.name | test("Número|Guardar") | not)) | .name] | sort')"; break; }
  done
  [ "$etapas" != '[]' ] || etapas='["Build anterior al panel"]'
  salida sha "$sha"; salida etapas "$etapas"
  resumen "Desplegar **$BUILD**. En producción ahora: ${hay:-sin dato}."
}

instalar() {
  local desde id="" estado antes="" ahora limite=$((SECONDS + ${ESPERA:-3300}))
  desde="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  api -X POST "repos/$REPO/actions/workflows/$PIPELINE/dispatches" -f ref=develop -f "inputs[version]=$VERSION" -f "inputs[sha]=$SHA" > /dev/null ||
    error "No se pudo iniciar la instalación de $BUILD."
  for _ in $(seq 1 24); do
    id="$(api "repos/$REPO/actions/workflows/$PIPELINE/runs?event=workflow_dispatch&created=%3E%3D$desde&per_page=20" \
      --jq "[.workflow_runs[] | select(.display_title == \"deploy $VERSION\")][0].id // empty" || true)"
    [ -z "$id" ] || break
    sleep "${PAUSA:-5}"
  done
  [ -n "$id" ] || error "La instalación no empezó."
  while :; do
    ahora="$(api "repos/$REPO/actions/runs/$id/jobs?per_page=50" --jq '.jobs[] | select(.conclusion != "skipped") | "\(.name): \(.conclusion // .status)"' || true)"
    [ "$ahora" = "$antes" ] || { echo "---"; echo "$ahora"; antes="$ahora"; }
    estado="$(api "repos/$REPO/actions/runs/$id" --jq '.conclusion // "sigue"' || echo sigue)"
    case "$estado" in success) break ;; sigue | "") ;; *) error "$BUILD falló. Si llegó a instalarse, su pipeline vuelve solo a la versión anterior (menos la base)." ;; esac
    [ $SECONDS -lt $limite ] || error "Tardó demasiado. Revisa el pipeline deploy de $PROYECTO."
    sleep "${PAUSA:-15}"
  done
  resumen "**$BUILD** instalado."
}

revisar() {
  local quiere="${VERSION#v}" hay=""; quiere="${quiere%%+*}"
  for _ in $(seq 1 12); do
    hay="$(publicada)"
    [ "$hay" != "$quiere" ] || { resumen "Producción responde con **$hay**."; return 0; }
    sleep "${PAUSA:-10}"
  done
  error "Producción responde '${hay:-nada}' y se esperaba $quiere."
}

lista() { # trae los builds de cada proyecto como etiquetas de este repositorio
  local p t nuevos=0 fallo=0 tags hay
  # Sin token todavía: la revisión automática no avisa con un error cada 10 minutos.
  [ -n "${GH_TOKEN:-}" ] || [ "${GITHUB_EVENT_NAME:-}" != schedule ] || { echo "Falta TOKEN_DESPLIEGUES."; return 0; }
  con_token
  for p in $PROYECTOS; do
    proyecto "$p"
    tags="$(api "repos/$REPO/tags?per_page=30" --jq '.[].name')" || { echo "::error::No se pudo leer $p: revisa el token."; fallo=1; continue; }
    hay=""; [ "$p" != base ] || hay="$(publicada)"
    for t in $tags; do
      [[ "$t" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(\+[0-9]+)?$ ]] || continue
      # La base no vuelve atrás: no se ofrecen sus builds anteriores.
      [ -z "$hay" ] || [ "$(printf '%s\n' "$hay" "${t#v}" | sort -V | tail -1)" = "${t#v}" ] || continue
      git rev-parse -q --verify "refs/tags/$p-$t" > /dev/null || { nuevos=$((nuevos + 1)); resumen "Build nuevo: **$p-$t**"; }
      # Siempre apuntan al panel actual, para que todos usen el mismo pipeline.
      git tag -f "$p-$t" > /dev/null
    done
  done
  git push -q -f origin --tags
  [ $nuevos -gt 0 ] || resumen "No hay builds nuevos."
  return $fallo
}

case "${1:-}" in
  lista) lista ;;
  preparar | instalar | revisar) separar; "$1" ;;
  *) error "Uso: panel.sh lista | preparar | instalar | revisar" ;;
esac
