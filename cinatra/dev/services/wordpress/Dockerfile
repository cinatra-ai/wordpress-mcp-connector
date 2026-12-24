# WordPress for the development services of this connector, with wp-cli and the
# MCP plugins built in.
#
# The stock `wordpress:` image has neither git and wp-cli nor the plugins. They
# are added at build time, so the first start only has to install WordPress and
# activate the plugins.
#
# Every downloaded file is bound to a version and a sha256, and the base image to
# a digest. pins.lock records the values; the ARG defaults below must equal it
# (src/__tests__/dev-services.test.ts compares them). WordPress 6.9 has the
# Abilities API in core, so no plugin is needed for it.
#
# The plugins go into /usr/src/wordpress, not into /var/www/html: the official
# entrypoint copies the first into the empty volume that is mounted on the
# second. A volume that already has files does not get them again; entrypoint.sh
# fetches the same pinned files when they are missing.
#
# At a change of the base image:
#   docker buildx imagetools inspect wordpress:6.9-php8.3-apache
FROM wordpress:6.9-php8.3-apache@sha256:5d2c212561c4b5442ebc4d98933a9cbadcf3dee8888ed3fd9ed44667c27cc905

# Versions have no leading "v"; the release address adds it. entrypoint.sh has
# the same defaults.
ARG MCP_ADAPTER_VERSION=0.5.0
ARG MCP_ADAPTER_SHA256=a13f253c7bf4314b6cce7e238be2d5857eee66242bfe5ff5cb5576f74dc41593
ARG EAFM_VERSION=2.0.20
ARG EAFM_SHA256=5c3a2b287c73d85503e5118957475fbec598c548f50bc873f05f0293a131553a
ARG WP_CLI_VERSION=2.12.0
ARG WP_CLI_SHA256=ce34ddd838f7351d6759068d09793f26755463b4a4610a5a5c0a97b68220d85c

# Composer runs as root inside the build. No build step uses it: it stays
# available in the container and for the fallback in entrypoint.sh.
ENV COMPOSER_ALLOW_SUPERUSER=1

# less and the database client are for a developer who works in the container.
RUN set -eux; \
    apt-get update; \
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        git unzip less ca-certificates default-mysql-client; \
    rm -rf /var/lib/apt/lists/*

# Composer 2 (copied from the official composer image — no network installer).
COPY --from=composer:2@sha256:e9b7acaf51666397cca0df2e570b7e1bf01a3bb8154737244025b6e215baaa0e /usr/bin/composer /usr/bin/composer

# wp-cli, a tagged release, checked against its sha256.
RUN set -eux; \
    curl -fsSLo /usr/local/bin/wp \
        "https://github.com/wp-cli/wp-cli/releases/download/v${WP_CLI_VERSION}/wp-cli-${WP_CLI_VERSION}.phar"; \
    echo "${WP_CLI_SHA256}  /usr/local/bin/wp" | sha256sum -c -; \
    chmod +x /usr/local/bin/wp

# mcp-adapter and enable-abilities-for-mcp from their release files. No
# `composer install`: the mcp-adapter file already has its vendor/ folder
# (pins.lock, bundlesVendor) and the other plugin needs none. Each file unpacks
# to one folder with the name of the plugin.
RUN set -eux; \
    plugins_dir=/usr/src/wordpress/wp-content/plugins; \
    curl -fsSLo /tmp/mcp-adapter.zip \
        "https://github.com/WordPress/mcp-adapter/releases/download/v${MCP_ADAPTER_VERSION}/mcp-adapter.zip"; \
    echo "${MCP_ADAPTER_SHA256}  /tmp/mcp-adapter.zip" | sha256sum -c -; \
    unzip -q /tmp/mcp-adapter.zip -d "$plugins_dir"; \
    rm -f /tmp/mcp-adapter.zip; \
    curl -fsSLo /tmp/eafm.zip \
        "https://downloads.wordpress.org/plugin/enable-abilities-for-mcp.${EAFM_VERSION}.zip"; \
    echo "${EAFM_SHA256}  /tmp/eafm.zip" | sha256sum -c -; \
    unzip -q /tmp/eafm.zip -d "$plugins_dir"; \
    rm -f /tmp/eafm.zip; \
    chown -R www-data:www-data \
        "$plugins_dir/mcp-adapter" "$plugins_dir/enable-abilities-for-mcp"

# Two test plugins from this folder. fixture-thirdparty-mcp stands for any
# community plugin that brings its own abilities and its own MCP server.
COPY --chown=www-data:www-data fixture-plugin/ \
    /usr/src/wordpress/wp-content/plugins/fixture-thirdparty-mcp/

# scale-smoke-plugin brings an MCP server with many read abilities.
COPY --chown=www-data:www-data scale-smoke-plugin/ \
    /usr/src/wordpress/wp-content/plugins/scale-smoke-plugin/

# compose.yml puts entrypoint.sh in front; it ends in the official entrypoint.
CMD ["apache2-foreground"]
