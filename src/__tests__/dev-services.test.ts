// The development hook finds WordPress by a fixed container name and port. The
// compose file in cinatra/dev/services/ must bring up exactly those by default, on the
// WordPress service, must run the pinned images and plugins, and must publish
// nothing beyond the loopback interface.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";

import { LOCAL_WORDPRESS } from "../dev-setup";

type Port =
  | string
  | number
  | { host_ip?: string; published?: string | number; target?: string | number; protocol?: string };
type Service = {
  image?: string;
  build?: { args?: Record<string, string> };
  container_name?: string;
  network_mode?: string;
  extends?: unknown;
  ports?: Port[];
  volumes?: unknown[];
  extra_hosts?: string[];
  environment?: Record<string, string>;
};

const read = (path: string): string => readFileSync(join(__dirname, "../../cinatra/dev/services", path), "utf8");

const composePath = "./cinatra/dev/services/compose.yml";
const root = join(__dirname, "../..");

// Merge keys on: Compose resolves `<<`, so a port that arrives through one counts.
const file = parse(readFileSync(join(root, composePath), "utf8"), { merge: true }) as { include?: unknown; services: Record<string, Service> };
const { services } = file;

/** A value with every `${NAME:-default}` and `${NAME-default}` replaced by its default. */
const byDefault = (value: unknown): string =>
  String(value ?? "").replace(/\$\{[A-Za-z_][A-Za-z0-9_]*:?-([^}]*)\}/g, "$1");

/**
 * One published port in one spelling, whichever form the file uses: quoted or
 * not, short or long, with TCP named or left out. A port without a host address
 * is open on every interface. `mode` has no effect outside a swarm, so it is
 * not read.
 */
const mapping = (port: Port): string => {
  let ip: string;
  let published: string;
  let target: string;
  let protocol: string;
  if (typeof port === "object") {
    ip = byDefault(port.host_ip);
    published = byDefault(port.published);
    target = byDefault(port.target);
    protocol = byDefault(port.protocol);
  } else {
    // [[host address:]host port:]container port[/protocol]; an IPv6 address stands in brackets.
    const [address = "", named = ""] = byDefault(port).split("/");
    const parts = address.split(":");
    protocol = named;
    target = parts.pop() ?? "";
    published = parts.pop() ?? "";
    ip = parts.join(":").replace(/^\[|\]$/g, "");
  }
  return `${ip || "every interface"} ${published || "any port"} -> ${target}/${protocol.toLowerCase() || "tcp"}`;
};

/** The published ports of a service, without order and without repeats. */
const mappings = (service: Service): string[] => [...new Set((service.ports ?? []).map(mapping))].sort();

/** An image name without the parts Docker adds itself. */
const image = (name: unknown): string => byDefault(name).replace(/^docker\.io\//, "").replace(/^library\//, "");

/** The defaults of `ARG NAME=value` (Dockerfile) and `NAME="${NAME:-value}"` (entrypoint). */
const defaults = (text: string, line: RegExp): Record<string, string> =>
  Object.fromEntries([...text.matchAll(line)].map((m) => [m[1], m[2]]));

/** Docker pulls by digest, so the digest decides what runs. */
const MARIADB = "mariadb:11.4@sha256:a106fece95d9c406df814614fb6c7922df0687a04b38810c794223e12758eca0";
const WORDPRESS =
  "wordpress:6.9-php8.3-apache@sha256:5d2c212561c4b5442ebc4d98933a9cbadcf3dee8888ed3fd9ed44667c27cc905";
const COMPOSER = "composer:2@sha256:e9b7acaf51666397cca0df2e570b7e1bf01a3bb8154737244025b6e215baaa0e";
const PINS = {
  MCP_ADAPTER_VERSION: "0.5.0",
  MCP_ADAPTER_SHA256: "a13f253c7bf4314b6cce7e238be2d5857eee66242bfe5ff5cb5576f74dc41593",
  EAFM_VERSION: "2.0.20",
  EAFM_SHA256: "5c3a2b287c73d85503e5118957475fbec598c548f50bc873f05f0293a131553a",
  WP_CLI_VERSION: "2.12.0",
  WP_CLI_SHA256: "ce34ddd838f7351d6759068d09793f26755463b4a4610a5a5c0a97b68220d85c",
};

describe("cinatra/dev/services/compose.yml", () => {
  it("is the file the manifest declares, so Cinatra's demo setup starts it", () => {
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    expect(manifest.cinatra.devServices).toBe(composePath);
  });

  it("uses the manifest's development overrides for the container prefix and ports", () => {
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const prefix = "CINATRA_EXT_CINATRA_HAI_SWORDPRESS_HMCP_HCONNECTOR__DEV_CONTAINER_PREFIX";
    const httpPort = "CINATRA_EXT_CINATRA_HAI_SWORDPRESS_HMCP_HCONNECTOR__DEV_HTTP_PORT";
    const declared = Object.entries(manifest.cinatra.envOverrides).filter(([, target]) =>
      String(target).startsWith("settings:dev"),
    );
    expect(Object.fromEntries(declared)).toEqual({
      [prefix]: "settings:devContainerPrefix",
      [httpPort]: "settings:devHttpPort",
    });

    // Each override alone changes its own fields and leaves the others at their defaults.
    const fields = (overrides: Record<string, string>) => {
      const source = read("compose.yml").replace(/\$\{(\w+):?-[^}]*\}/g, (expression, key) => overrides[key] ?? expression);
      const changed = parse(source, { merge: true }).services as Record<string, Service>;
      return {
        names: [changed.wordpress, changed["wordpress-db"]].map((s) => byDefault(s.container_name)),
        ports: [changed.wordpress, changed["wordpress-db"]].map(mappings),
        address: byDefault(changed.wordpress.environment?.WP_DEV_URL),
      };
    };
    const byPrefix = { names: ["cinatra-preview-1", "cinatra-preview-db-1"] };
    const unchanged = fields({});
    const [[site], database] = unchanged.ports;
    expect(site).toContain(" 8080 -> 80/tcp");
    const byPort = { ports: [[site.replace(" 8080 ", " 9123 ")], database], address: "http://localhost:9123" };
    expect(fields({ [prefix]: "cinatra-preview" })).toEqual({ ...unchanged, ...byPrefix });
    expect(fields({ [httpPort]: "9123" })).toEqual({ ...unchanged, ...byPort });
    expect(fields({ [prefix]: "cinatra-preview", [httpPort]: "9123" })).toEqual({ ...byPrefix, ...byPort });
  });

  it("is complete in itself: no include and no extends", () => {
    expect(file.include).toBeUndefined();
    for (const [name, s] of Object.entries(services)) expect(s.extends, name).toBeUndefined();
  });

  it("gives WordPress the container name the development hook looks for", () => {
    expect(byDefault(services.wordpress.container_name)).toBe(LOCAL_WORDPRESS.containerName);
  });

  it("gives WordPress the port, the address and the user the development hook looks for", () => {
    const { port } = new URL(LOCAL_WORDPRESS.siteUrl);
    expect(mappings(services.wordpress).join("\n")).toContain(` ${port} -> 80/tcp`);
    expect(byDefault(services.wordpress.environment?.WP_DEV_URL)).toBe(LOCAL_WORDPRESS.siteUrl);
    expect(services.wordpress.environment?.WP_DEV_ADMIN_USER).toBe(LOCAL_WORDPRESS.adminUser);
  });

  it("starts the pinned database and the image it builds itself", () => {
    const images = Object.fromEntries(Object.entries(services).map(([name, s]) => [name, image(s.image)]));
    expect(images).toEqual({ "wordpress-db": MARIADB, wordpress: "cinatra-wordpress-dev:6.9-php8.3" });
  });

  // Only the IPv4 loopback address passes. `::1` is loopback too, but clients
  // that dial 127.0.0.1 would not reach it, so it is refused.
  it("publishes only the known ports, on 127.0.0.1", () => {
    const published = Object.fromEntries(
      Object.entries(services).flatMap(([name, s]) => (mappings(s).length > 0 ? [[name, mappings(s)]] : [])),
    );
    expect(published).toEqual({
      "wordpress-db": ["127.0.0.1 3307 -> 3306/tcp"],
      wordpress: ["127.0.0.1 8080 -> 80/tcp"],
    });
    // A service on the network of the host needs no port mapping to be reachable.
    for (const [name, s] of Object.entries(services)) expect(byDefault(s.network_mode), name).not.toBe("host");
  });

  it("writes out the folder of the Cinatra plugin: Cinatra's demo setup refuses a variable in a mount", () => {
    expect(services.wordpress.volumes).toContain("./wordpress-plugin:/var/www/html/wp-content/plugins/cinatra");
  });

  it("lets WordPress, the service that calls Cinatra, reach the host", () => {
    expect(services.wordpress.extra_hosts).toContain("host.docker.internal:host-gateway");
    expect(byDefault(services.wordpress.environment?.CINATRA_BASE_URL)).toBe("http://host.docker.internal:3000");
  });
});

describe("the pins of the WordPress image", () => {
  const dockerfile = read("wordpress/Dockerfile");
  const entrypoint = read("wordpress/entrypoint.sh");

  it("builds from the pinned base images", () => {
    const from = [...dockerfile.matchAll(/^(?:FROM|COPY --from=)\s*(\S+)/gm)].map((m) => image(m[1]));
    expect(from).toEqual([WORDPRESS, COMPOSER]);
  });

  it("records the pins in pins.lock", () => {
    const { baseImage, mcpAdapter, enableAbilitiesForMcp, wpCli } = JSON.parse(read("wordpress/pins.lock"));
    expect(`${baseImage.ref}@${baseImage.digest}`).toBe(WORDPRESS);
    expect({
      MCP_ADAPTER_VERSION: mcpAdapter.version,
      MCP_ADAPTER_SHA256: mcpAdapter.sha256,
      EAFM_VERSION: enableAbilitiesForMcp.version,
      EAFM_SHA256: enableAbilitiesForMcp.sha256,
      WP_CLI_VERSION: wpCli.version,
      WP_CLI_SHA256: wpCli.sha256,
    }).toEqual(PINS);
  });

  it("downloads from the recorded addresses, in the Dockerfile and in the entrypoint", () => {
    const { mcpAdapter, enableAbilitiesForMcp, wpCli } = JSON.parse(read("wordpress/pins.lock"));
    const recorded = [mcpAdapter.url, enableAbilitiesForMcp.url, wpCli.url].sort();
    const withPins = (url: string) => url.replace(/\$\{([A-Z_]+)\}/g, (_, name) => PINS[name as keyof typeof PINS]);
    const found = (text: string, url: RegExp) => [...text.matchAll(url)].map((m) => withPins(m[1])).sort();
    expect(found(dockerfile, /"(https:[^"]+)"/g)).toEqual(recorded);
    expect(found(entrypoint, /^[A-Z_]+_URL="\$\{[A-Z_]+_URL:-(https:.*)\}"$/gm)).toEqual(recorded);
  });

  it("uses the same pins in the Dockerfile", () => {
    expect(defaults(dockerfile, /^ARG ([A-Z0-9_]+)=(\S+)$/gm)).toEqual(PINS);
  });

  it("uses the same pins in the entrypoint", () => {
    expect(defaults(entrypoint, /^([A-Z_]+_(?:VERSION|SHA256))="\$\{\1:-([^}]*)\}"$/gm)).toEqual(PINS);
  });

  it("uses the same versions in the build arguments", () => {
    const { MCP_ADAPTER_VERSION, EAFM_VERSION, WP_CLI_VERSION } = PINS;
    expect(services.wordpress.build?.args).toEqual({ MCP_ADAPTER_VERSION, EAFM_VERSION, WP_CLI_VERSION });
  });
});

// Runs functions of the entrypoint in Bash, with the outside commands replaced.
describe("the entrypoint after a failed step", () => {
  let site: string;
  const plugin = (name: string) => join(site, "wp-content/plugins", name);

  beforeEach(() => {
    site = mkdtempSync(join(tmpdir(), "wp-entrypoint-"));
    for (const name of ["mcp-adapter/vendor", "enable-abilities-for-mcp", "fixture-thirdparty-mcp", "scale-smoke-plugin"])
      mkdirSync(plugin(name), { recursive: true });
    for (const file of ["mcp-adapter/mcp-adapter.php", "mcp-adapter/vendor/autoload.php", "enable-abilities-for-mcp/enable-abilities-for-mcp.php"])
      writeFileSync(plugin(file), "old");
    for (const file of ["wp-config.php", "seed.php"]) writeFileSync(join(site, file), "");
    mkdirSync(join(site, "wp-includes"));
    writeFileSync(join(site, "wp-includes/version.php"), "");
  });
  afterEach(() => rmSync(site, { recursive: true, force: true }));

  const bootstrap = (change = "") => {
    const functions = read("wordpress/entrypoint.sh").replace(/^main "\$@"$/m, "");
    const script = `${functions}
WP_PATH="$SITE"; PLUGINS_DIR="$SITE/wp-content/plugins"; READY_FILE="$SITE/ready"; SEED_CONTENT_SCRIPT="$SITE/seed.php"
ADAPTER_DIR="$PLUGINS_DIR/mcp-adapter"; EAFM_DIR="$PLUGINS_DIR/enable-abilities-for-mcp"
sleep() { :; }; chown() { :; }; curl() { echo zip > "$2"; }; sha256sum() { cat > /dev/null; }
unzip() { mkdir -p "$4/any/vendor"; for f in mcp-adapter.php enable-abilities-for-mcp.php vendor/autoload.php; do echo new > "$4/any/$f"; done; }
wp() { case "$*" in *"plugin activate"*) [ -d "$PLUGINS_DIR/\${!#}" ];; esac; }
${change}
bootstrap`;
    const { stdout } = spawnSync("bash", ["-c", script], { encoding: "utf8", env: { ...process.env, SITE: site } });
    return { log: stdout, ready: existsSync(join(site, "ready")) };
  };
  const adapter = () => readFileSync(plugin("mcp-adapter/mcp-adapter.php"), "utf8").trim();

  it("is ready when every step succeeds, also without a clone of the Cinatra plugin", () => {
    expect(bootstrap().ready).toBe(true);
  });

  it("replaces an incomplete plugin with the checked download", () => {
    rmSync(plugin("mcp-adapter/vendor"), { recursive: true });
    expect(bootstrap().ready).toBe(true);
    expect(adapter()).toBe("new");
  });

  it.each([
    ["download failed", "curl() { return 22; }"],
    ["wrong checksum", "sha256sum() { cat > /dev/null; return 1; }"],
    ["unzip failed", "unzip() { mkdir -p \"$4/any\"; return 9; }"],
  ])("keeps the existing plugin and is not ready: %s", (reason, change) => {
    rmSync(plugin("mcp-adapter/vendor"), { recursive: true });
    const { log, ready } = bootstrap(change);
    expect(log).toContain(`ERROR: mcp-adapter: ${reason}`);
    expect(adapter()).toBe("old");
    expect(ready).toBe(false);
  });

  it("is not ready when a required plugin is missing", () => {
    rmSync(plugin("fixture-thirdparty-mcp"), { recursive: true });
    const { log, ready } = bootstrap();
    expect(log).toContain("ERROR: plugin fixture-thirdparty-mcp is not active");
    expect(ready).toBe(false);
  });

  it.each(["db query", "core i", "rewrite structure", "rewrite flush", "eval-file"])("is not ready when wp %s fails", (command) => {
    const { log, ready } = bootstrap(`wp() { case "$*" in *"${command}"*) return 1;; esac; }`);
    expect(log).toContain("ERROR: Bootstrap failed");
    expect(ready).toBe(false);
  });
});
