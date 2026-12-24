# WordPress MCP

Connect self-hosted WordPress sites so Cinatra agents can read posts, create drafts, edit live articles, upload media, and run an in-CMS chat widget. Install the wordpress/mcp-adapter plugin on each site, then add each site in the connector settings page with its URL, admin username, and an Application Password (WordPress: Users > Profile > Application Passwords). External MCP toolbox reachability also needs workspace chat, a per-instance opt-in, and a non-empty verified read allowlist; private or local URLs are skipped. Edits to published posts demote first, so the previous live revision stays in WordPress revision history. The connector exports `wordpress_site_tools_list`, `wordpress_site_tool_call` and `wordpress_site_tool_write`, which reach any ability a site's own MCP catalog exposes (list first, then call by `toolName`). `wordpress_site_tool_call` is read-only: it forwards an ability only when it is a known read and its one catalog row, on the server that runs it, is marked read-only, and refuses any other with one fixed message. It needs a Cinatra version with guarded site-tool calls. `wordpress_site_tool_write` forwards any ability, publishing included, and is the only tool declared `outward`, so a host that reads it holds each call for the person's recorded decision. `wordpress_content_editor_run` is a separately gated, dispatch-only relay to the in-CMS content-editor agent. Calls run through per-instance authorization and fail closed if unbound. If an instance shows "not installed" or "auth_error", check the plugin is active and the Application Password is current.

This connector owns its WordPress REST client and registers its connection, content, and widget-auth capabilities at activation; the core ships no WordPress client code. Its `cinatra.devSetup` hook provisions the local WordPress fixture in dev.

## Development services

`cinatra/dev/services/compose.yml` starts WordPress 6.9 with a MariaDB database, wp-cli, the MCP plugins `mcp-adapter` 0.5.0 and `enable-abilities-for-mcp` 2.0.20, two test plugins and some demo posts, for local work on this connector. It needs Docker and an image build on the first start. Every login in the file is a fixed development value, so never use it for production. Run the commands in the root folder of this repository.

1. Clone the Cinatra plugin into the folder the compose file mounts (git ignores it): `git clone https://github.com/cinatra-ai/wordpress-plugin.git cinatra/dev/services/wordpress-plugin`. Without it the site runs, but the widget and Cinatra's development setup do not. Clone before the first start: Docker creates an empty folder in its place.
2. Start WordPress and wait until it is installed and filled: `docker compose -f cinatra/dev/services/compose.yml up -d --build --wait`. It answers on `http://localhost:8080`; sign in at `/wp-admin/` as `admin` with the password `admin`. If Compose reports WordPress as unhealthy, `docker compose -f cinatra/dev/services/compose.yml logs wordpress` names the failed step in an `ERROR` line.
3. Stop: `docker compose -f cinatra/dev/services/compose.yml down`. Add `-v` to delete the data too.

Set a variable in the shell or in `cinatra/dev/services/.env` (git ignores the file):

| Variable | Default | Meaning |
|---|---|---|
| `WORDPRESS_DEV_HTTP_PORT` | `8080` | Port of WordPress on this machine; set it before the first start, WordPress stores its address |
| `WORDPRESS_DEV_DB_PORT` | `3307` | Port of MariaDB on this machine |
| `WORDPRESS_DEV_CONTAINER_PREFIX` | `cinatra-wordpress` | Start of every container name |
| `WORDPRESS_DEV_ADMIN_PASSWORD` | `admin` | Password of the WordPress user `admin`; set it before the first start |
| `WORDPRESS_DEV_DB_PASSWORD` | `wordpress` | Password of the database user `wordpress`; set it before the first start |
| `WORDPRESS_DEV_DB_ROOT_PASSWORD` | `wordpress-root` | Password of the database user `root`; set it before the first start |
| `WORDPRESS_DEV_PLUGIN_DIR` | `./wordpress-plugin` | Folder of the Cinatra plugin, relative to `cinatra/dev/services/` |
| `WORDPRESS_DEV_CINATRA_URL` | `http://host.docker.internal:3000` | Where the plugin sends its server-side calls; the plugin accepts only `localhost`, `127.0.0.1` and `host.docker.internal` as the host |

Cinatra's development setup finds WordPress by the container name `cinatra-wordpress-1` and port 8080. With another prefix or port, add the site on the settings page.

The services are those of the `wordpress` profile in the Cinatra repository. The differences: both ports are published on `127.0.0.1` only, the MariaDB and Composer images are bound to a digest, WordPress has a health check, the entrypoint reports a failed step instead of going on and never replaces a plugin with an unchecked file, the values in the table are variables, the demo content file holds only the WordPress part, no profile is needed, and the project has its own name and so its own data. The agent runtime, which that profile starts too, stays in the Cinatra repository. Both use the same container names and ports, so run only one at a time and remove the other with `down` first.

## Works with

- WordPress (self-hosted, version 5.6 or later with the Cinatra mcp-adapter plugin)

## Capabilities

- Connect one or more WordPress sites to your Cinatra workspace
- Browse and read recent published posts on any connected site
- Create new draft posts and update existing ones from your agents
- Edit live published posts while preserving the previous revision in WordPress history
- Upload images to a site's media library
- Run an in-CMS chat widget that makes inline edits to the open post in the WordPress editor
- Receive a webhook notification when a post is published on a connected site
