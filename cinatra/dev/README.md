# Development services

`cinatra/dev/services/compose.yml` starts WordPress 6.9 with a MariaDB database, wp-cli, the MCP plugins `mcp-adapter` 0.5.0 and `enable-abilities-for-mcp` 2.0.20, two test plugins and some demo posts, for local work on this connector. It needs Docker and an image build on the first start. Every login in the file is a fixed development value, so never use it for production. Run the commands in the root folder of this repository.

1. Clone the Cinatra plugin into the folder the compose file mounts (git ignores it): `git clone https://github.com/cinatra-ai/wordpress-plugin.git cinatra/dev/services/wordpress-plugin`. Without it the site runs, but the widget and Cinatra's development setup do not. Clone before the first start: Docker creates an empty folder in its place.
2. Start WordPress and wait until it is installed and filled: `docker compose -f cinatra/dev/services/compose.yml up -d --build --wait`. It answers on `http://localhost:8080`; sign in at `/wp-admin/` as `admin` with the password `admin`. If Compose reports WordPress as unhealthy, `docker compose -f cinatra/dev/services/compose.yml logs wordpress` names the failed step in an `ERROR` line.
3. Stop: `docker compose -f cinatra/dev/services/compose.yml down`. Add `-v` to delete the data too.

Set a variable in the shell or in `cinatra/dev/services/.env` (git ignores the file):

| Variable | Default | Meaning |
|---|---|---|
| `CINATRA_EXT_CINATRA_HAI_SWORDPRESS_HMCP_HCONNECTOR__DEV_HTTP_PORT` | `8080` | Port of WordPress on this machine; set it before the first start, WordPress stores its address |
| `WORDPRESS_DEV_DB_PORT` | `3307` | Port of MariaDB on this machine |
| `CINATRA_EXT_CINATRA_HAI_SWORDPRESS_HMCP_HCONNECTOR__DEV_CONTAINER_PREFIX` | `cinatra-wordpress` | Start of every container name: `cinatra-` and then lower-case letters, digits and single hyphens; Cinatra reaches no container with another name |
| `WORDPRESS_DEV_ADMIN_PASSWORD` | `admin` | Password of the WordPress user `admin`; set it before the first start |
| `WORDPRESS_DEV_DB_PASSWORD` | `wordpress` | Password of the database user `wordpress`; set it before the first start |
| `WORDPRESS_DEV_DB_ROOT_PASSWORD` | `wordpress-root` | Password of the database user `root`; set it before the first start |
| `WORDPRESS_DEV_CINATRA_URL` | `http://host.docker.internal:3000` | Where the plugin sends its server-side calls; the plugin accepts only `localhost`, `127.0.0.1` and `host.docker.internal` as the host |

Cinatra's development setup follows the container prefix and HTTP port in the table. Set the same variables for the application and Docker Compose. When Cinatra cannot read them, the setup is skipped.

The services are those of the `wordpress` profile in the Cinatra repository. The differences: both ports are published on `127.0.0.1` only, the MariaDB and Composer images are bound to a digest, WordPress has a health check, the entrypoint reports a failed step instead of going on and never replaces a plugin with an unchecked file, the values in the table are variables, the demo content file holds only the WordPress part, no profile is needed, and the project has its own name and so its own data. The agent runtime, which that profile starts too, stays in the Cinatra repository. Both use the same container names and ports, so run only one at a time and remove the other with `down` first.
