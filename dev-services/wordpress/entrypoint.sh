#!/usr/bin/env bash
set -euo pipefail

# Entrypoint of the development WordPress. It starts a background task and then
# hands over to the official entrypoint of the image, which starts Apache. The
# background task waits for the WordPress files and the database, installs
# WordPress when needed, makes sure the pinned MCP plugins are present, activates
# the plugins, adds the demo content, and writes READY_FILE, which the health
# check in ../compose.yml looks for. When a step fails, it logs an ERROR line and
# writes no READY_FILE. Only the Cinatra plugin is optional.
#
# Bash ignores `set -e` in a function that is called in a condition or left of
# `||`. All steps of the background task are, so each of them returns its own
# failures.
#
# The image already holds the tools and the plugins (Dockerfile), so
# install_tools and ensure_* normally do nothing. They fetch the same pinned,
# checksummed files when the volume is older than the image or when somebody runs
# the stock `wordpress:` image. A complete plugin folder is left as it is.

# Pins. The values must equal pins.lock (src/__tests__/dev-services.test.ts
# compares them). Versions have no leading "v"; the release address adds it.
MCP_ADAPTER_VERSION="${MCP_ADAPTER_VERSION:-0.5.0}"
MCP_ADAPTER_SHA256="${MCP_ADAPTER_SHA256:-a13f253c7bf4314b6cce7e238be2d5857eee66242bfe5ff5cb5576f74dc41593}"
MCP_ADAPTER_URL="${MCP_ADAPTER_URL:-https://github.com/WordPress/mcp-adapter/releases/download/v${MCP_ADAPTER_VERSION}/mcp-adapter.zip}"
# enable-abilities-for-mcp exposes WP-core `ewpa/*` + registered abilities as MCP
# tools; the WordPress.org distribution ships built (no vendor tree required).
EAFM_VERSION="${EAFM_VERSION:-2.0.20}"
EAFM_SHA256="${EAFM_SHA256:-5c3a2b287c73d85503e5118957475fbec598c548f50bc873f05f0293a131553a}"
EAFM_URL="${EAFM_URL:-https://downloads.wordpress.org/plugin/enable-abilities-for-mcp.${EAFM_VERSION}.zip}"
# wp-cli pinned to a tagged release + sha256 (was the unpinned builds channel).
WP_CLI_VERSION="${WP_CLI_VERSION:-2.12.0}"
WP_CLI_SHA256="${WP_CLI_SHA256:-ce34ddd838f7351d6759068d09793f26755463b4a4610a5a5c0a97b68220d85c}"
WP_CLI_URL="${WP_CLI_URL:-https://github.com/wp-cli/wp-cli/releases/download/v${WP_CLI_VERSION}/wp-cli-${WP_CLI_VERSION}.phar}"

WP_DEV_URL="${WP_DEV_URL:-http://localhost:8080}"
WP_DEV_ADMIN_USER="${WP_DEV_ADMIN_USER:-admin}"
WP_DEV_ADMIN_PASS="${WP_DEV_ADMIN_PASS:-admin}"
# `dev@localhost` has no TLD dot, so WordPress's is_email() rejects it and
# `wp core install` fails. The reserved example.com domain works.
WP_DEV_ADMIN_EMAIL="${WP_DEV_ADMIN_EMAIL:-dev@example.com}"

WP_PATH=/var/www/html
PLUGINS_DIR="$WP_PATH/wp-content/plugins"
ADAPTER_DIR="$PLUGINS_DIR/mcp-adapter"
EAFM_DIR="$PLUGINS_DIR/enable-abilities-for-mcp"
# Outside the volume, so it belongs to this container only.
READY_FILE=/tmp/cinatra-wp-ready

log() { printf "[cinatra-wp] %s\n" "$*"; }

install_tools() {
  # Install wp-cli, git, unzip if missing. apt updates on first boot of a fresh
  # container (not volume — these live in the image layer).
  local need_apt=0
  command -v git >/dev/null 2>&1 || need_apt=1
  command -v unzip >/dev/null 2>&1 || need_apt=1

  if [ "$need_apt" = "1" ]; then
    log "Installing git, unzip via apt-get..."
    apt-get update -qq
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      git unzip less ca-certificates default-mysql-client >/dev/null
    rm -rf /var/lib/apt/lists/*
  fi

  if ! command -v wp >/dev/null 2>&1; then
    log "Installing pinned wp-cli ${WP_CLI_VERSION}..."
    curl -fsSLo /usr/local/bin/wp "$WP_CLI_URL"
    echo "${WP_CLI_SHA256}  /usr/local/bin/wp" | sha256sum -c -
    chmod +x /usr/local/bin/wp
  fi
}

wait_for_core_files() {
  log "Waiting for WordPress core files at $WP_PATH/wp-includes/version.php..."
  local tries=0
  while [ ! -f "$WP_PATH/wp-includes/version.php" ]; do
    tries=$((tries + 1))
    if [ "$tries" -gt 120 ]; then
      log "ERROR: core files did not appear after 120s, giving up"
      return 1
    fi
    sleep 1
  done
  log "Core files ready."
}

wait_for_config() {
  log "Waiting for wp-config.php (created by official entrypoint)..."
  local tries=0
  while [ ! -f "$WP_PATH/wp-config.php" ]; do
    tries=$((tries + 1))
    if [ "$tries" -gt 60 ]; then
      log "ERROR: wp-config.php did not appear after 60s"
      return 1
    fi
    sleep 1
  done
  log "wp-config.php ready."
}

wait_for_db() {
  log "Waiting for DB connection..."
  local tries=0
  # Use SELECT 1 — simpler than db check which runs mysqlcheck and fails on empty DB
  while ! wp --path="$WP_PATH" --allow-root db query "SELECT 1" >/dev/null 2>&1; do
    tries=$((tries + 1))
    if [ "$tries" -gt 60 ]; then
      log "ERROR: DB not reachable after 60s"
      return 1
    fi
    sleep 1
  done
  log "DB reachable."
}

install_wp_core_if_needed() {
  if wp --path="$WP_PATH" --allow-root core is-installed >/dev/null 2>&1; then
    log "WP core already installed, skipping install."
    return 0
  fi
  log "Running wp core install..."
  wp --path="$WP_PATH" --allow-root core install \
    --url="$WP_DEV_URL" \
    --title="Cinatra Dev" \
    --admin_user="$WP_DEV_ADMIN_USER" \
    --admin_password="$WP_DEV_ADMIN_PASS" \
    --admin_email="$WP_DEV_ADMIN_EMAIL" \
    --skip-email
}

configure_permalinks() {
  # WordPress serves pretty /wp-json/ REST URLs only when a NON-plain permalink
  # structure is active. A fresh `wp core install` defaults to PLAIN, so
  # /wp-json/mcp/mcp-adapter-default-server 301-redirects (canonical) instead of
  # routing to the REST API — the MCP adapter route is then unreachable at its
  # pretty URL. Idempotent.
  log "Configuring pretty permalinks (so /wp-json/ REST routes serve)..."
  wp --path="$WP_PATH" --allow-root rewrite structure '/%postname%/' --hard \
    >/dev/null 2>&1 || { log "ERROR: rewrite structure failed"; return 1; }
  wp --path="$WP_PATH" --allow-root rewrite flush --hard \
    >/dev/null 2>&1 || { log "ERROR: rewrite flush failed"; return 1; }
}

plugin_is_complete() {
  # Completeness signal for a baked/copied/fetched plugin dir. A dir is COMPLETE
  # when its main plugin file exists AND (if it needs a composer vendor tree)
  # vendor/autoload.php exists. A baked image may strip provenance, and an
  # interrupted fetch can leave a partial dir. Args: <dir> <main-file-basename>
  # <needs-vendor:0|1>.
  local dir="$1" main_file="$2" needs_vendor="$3"
  [ -f "$dir/$main_file" ] || return 1
  if [ "$needs_vendor" = "1" ] && [ ! -f "$dir/vendor/autoload.php" ]; then
    return 1
  fi
  return 0
}

ensure_plugin() {
  # Idempotent ensure-at-pinned-artifact via a checksummed release ZIP. FAST-PATH:
  # the image has the plugin and the official entrypoint has already copied a
  # COMPLETE dir into the volume, so we skip without any network call. FALLBACK
  # (volume older than the image, or stock `wordpress:` image): fetch_plugin.
  #
  # Args: <name> <dir> <url> <sha256> <main-file-basename> <needs-vendor:0|1> <bundles-vendor:0|1>
  local name="$1" dir="$2" main_file="$5" needs_vendor="$6"

  if plugin_is_complete "$dir" "$main_file" "$needs_vendor"; then
    log "$name complete (baked/warm), skipping fetch."
    return 0
  fi

  # The work folder is in the plugins folder, so the last step is a rename on one
  # file system. WordPress ignores names that start with a dot.
  local work rc=0
  work="$(mktemp -d "$(dirname "$dir")/.fetch.XXXXXX")" \
    || { log "ERROR: $name: no work folder"; return 1; }
  fetch_plugin "$work" "$@" || rc=1
  if [ "$rc" = "0" ] || [ ! -e "$work/old" ]; then
    rm -rf "$work"
  else
    log "ERROR: $name: the previous folder could not be put back; it is in $work/old"
  fi
  return "$rc"
}

fetch_plugin() {
  # Download the pinned ZIP, verify its sha256, unzip it, and — only when the ZIP
  # does NOT bundle a vendor tree AND one is required — run composer install. The
  # existing dir is replaced only after every step before has succeeded.
  #
  # Args: <work-dir>, then the arguments of ensure_plugin.
  local work="$1" name="$2" dir="$3" url="$4" sha256="$5" main_file="$6" needs_vendor="$7" bundles_vendor="$8"
  local zip="$work/plugin.zip" inner kept="the existing folder is unchanged"

  log "$name incomplete or absent — fetching pinned ZIP $url ..."
  curl -fsSLo "$zip" "$url" || { log "ERROR: $name: download failed; $kept"; return 1; }
  echo "${sha256}  ${zip}" | sha256sum -c - || { log "ERROR: $name: wrong checksum; $kept"; return 1; }
  mkdir "$work/new" && unzip -q "$zip" -d "$work/new" || { log "ERROR: $name: unzip failed; $kept"; return 1; }
  # The release ZIP contains a single top-level plugin dir; move it into place so
  # the target slug is correct regardless of the archive's inner dir name.
  inner="$(find "$work/new" -mindepth 1 -maxdepth 1 -type d | head -n1)"
  [ -n "$inner" ] || { log "ERROR: $name: no folder in the ZIP; $kept"; return 1; }

  if [ "$needs_vendor" = "1" ] && [ "$bundles_vendor" != "1" ] && [ ! -f "$inner/vendor/autoload.php" ]; then
    log "Running composer install inside $name (ZIP did not bundle vendor)..."
    # --prefer-dist (zip, no per-package git clones), --no-scripts (no install-event
    # scripts at these pins). (No --no-audit: `composer install` runs no audit by
    # default and rejects the flag — it is update/require-only.)
    (cd "$inner" && COMPOSER_ALLOW_SUPERUSER=1 composer install \
      --no-dev --no-interaction --no-progress --prefer-dist --no-scripts) \
      || { log "ERROR: $name: composer install failed; $kept"; return 1; }
  fi

  plugin_is_complete "$inner" "$main_file" "$needs_vendor" \
    || { log "ERROR: $name: the ZIP is incomplete; $kept"; return 1; }
  chown -R www-data:www-data "$inner" || { log "ERROR: $name: chown failed; $kept"; return 1; }

  if [ -e "$dir" ]; then
    mv "$dir" "$work/old" || { log "ERROR: $name: could not replace the folder"; return 1; }
  fi
  if ! mv "$inner" "$dir"; then
    [ ! -e "$work/old" ] || mv "$work/old" "$dir"
    log "ERROR: $name: could not put the new folder in place"
    return 1
  fi
}

ensure_mcp_adapter() {
  # mcp-adapter's Autoloader fatals if vendor/autoload.php is missing, so vendor
  # IS required — needs_vendor=1. The 0.5.0 release ZIP bundles vendor/autoload.php
  # (pins.lock mcpAdapter.bundlesVendor=true), so bundles_vendor=1 → no composer.
  ensure_plugin "mcp-adapter" "$ADAPTER_DIR" \
    "$MCP_ADAPTER_URL" "$MCP_ADAPTER_SHA256" \
    "mcp-adapter.php" "1" "1"
}

ensure_enable_abilities_for_mcp() {
  # enable-abilities-for-mcp loads its includes directly (no vendor tree needed —
  # needs_vendor=0); the WordPress.org distribution ships built (bundles_vendor=1).
  ensure_plugin "enable-abilities-for-mcp" "$EAFM_DIR" \
    "$EAFM_URL" "$EAFM_SHA256" \
    "enable-abilities-for-mcp.php" "0" "1"
}

activate_plugin() {
  # wp-cli ends with an error when the plugin is missing or does not load, and
  # with success when it is already active. Arg: <plugin>.
  local out
  if ! out="$(wp --path="$WP_PATH" --allow-root plugin activate "$1" 2>&1)"; then
    printf '%s\n' "$out"
    log "ERROR: plugin $1 is not active"
    return 1
  fi
  printf '%s\n' "$out" | grep -v "already active" || true
}

activate_plugins() {
  log "Activating mcp-adapter + fixture-thirdparty-mcp + scale-smoke-plugin + enable-abilities-for-mcp + cinatra..."
  # Deterministic order (WP 6.9 core Abilities API is always loaded before
  # plugins, so there is no abilities-api-before-adapter constraint):
  #   1. mcp-adapter                — MCP server infrastructure / route factory
  #   2. fixture-thirdparty-mcp     — registers fixturelabs/* abilities + a
  #                                    dedicated MCP server (activated BEFORE eafm
  #                                    so its abilities pre-exist regardless of
  #                                    eafm's discovery lifecycle)
  #   3. scale-smoke-plugin         — registers scalesmoke/* read abilities + its
  #                                    own dedicated first-class MCP server
  #                                    (activated BEFORE eafm for the same reason)
  #   4. enable-abilities-for-mcp   — exposes WP-core + registered abilities as MCP tools
  #   5. cinatra                    — companion glue (bind-mounted, optional: a
  #                                    clone the developer makes)
  # Activate individually so one failure doesn't block the rest.
  local plugin failed=0
  for plugin in mcp-adapter fixture-thirdparty-mcp scale-smoke-plugin enable-abilities-for-mcp; do
    activate_plugin "$plugin" || failed=1
  done
  if [ -f "$PLUGINS_DIR/cinatra/cinatra.php" ]; then
    activate_plugin cinatra || failed=1
  else
    log "No clone of the Cinatra plugin is mounted — the site runs without it."
  fi
  return "$failed"
}

SEED_CONTENT_SCRIPT="/opt/cinatra-dev-content/seed-content.php"
SEED_CONTENT_JSON="/opt/cinatra-dev-content/seed-content.json"

seed_content() {
  # Seed generic, fictional demo posts/pages (idempotent), layered on top of
  # WordPress core's default Hello-world post + Sample Page. The script +
  # manifest are bind-mounted by ../compose.yml; the script ends with an error
  # when the manifest is unusable or an item could not be saved.
  if [ ! -f "$SEED_CONTENT_SCRIPT" ]; then
    log "ERROR: no dev-content seed script at $SEED_CONTENT_SCRIPT"
    return 1
  fi
  log "Seeding generic dev content via wp eval-file..."
  CINATRA_DEV_CONTENT_JSON="$SEED_CONTENT_JSON" \
    wp --path="$WP_PATH" --allow-root eval-file "$SEED_CONTENT_SCRIPT" \
    || { log "ERROR: dev content seeding failed"; return 1; }
}

bootstrap_steps() {
  # Nothing works without WordPress itself; the later steps all run, so one start
  # shows every failure.
  local failed=0
  wait_for_core_files || return 1
  wait_for_config || return 1
  wait_for_db || return 1
  install_wp_core_if_needed || { log "ERROR: wp core install failed"; return 1; }
  configure_permalinks || failed=1
  ensure_mcp_adapter || failed=1
  ensure_enable_abilities_for_mcp || failed=1
  activate_plugins || failed=1
  seed_content || failed=1
  return "$failed"
}

bootstrap() {
  if bootstrap_steps && touch "$READY_FILE"; then
    log "Bootstrap complete."
  else
    log "ERROR: Bootstrap failed (see the ERROR lines above). The health check does not pass."
  fi
}

main() {
  rm -f "$READY_FILE"
  install_tools
  # Run the plugin bootstrap in the background so Apache can start immediately.
  # Output still goes to docker compose logs via stdout.
  bootstrap &
  # Hand off to the official wordpress entrypoint.
  exec docker-entrypoint.sh "$@"
}

main "$@"
