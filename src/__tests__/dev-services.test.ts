// The development hook finds WordPress by a fixed container name and port. The
// compose file in dev-services/ must bring up exactly those by default, on the
// WordPress service, must run the pinned images and plugins, and must publish
// nothing beyond the loopback interface.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

import { LOCAL_WORDPRESS } from "../dev-setup";

type Port =
  | string
  | number
  | { host_ip?: string; published?: string | number; target?: number; protocol?: string; mode?: string };
type Service = {
  image?: string;
  build?: { args?: Record<string, string> };
  container_name?: string;
  network_mode?: string;
  extends?: unknown;
  ports?: Port[];
  extra_hosts?: string[];
  environment?: Record<string, string>;
};

const read = (path: string): string => readFileSync(join(__dirname, "../../dev-services", path), "utf8");

// Merge keys on: Compose resolves `<<`, so a port that arrives through one counts.
const file = parse(read("compose.yml"), { merge: true }) as { include?: unknown; services: Record<string, Service> };
const { services } = file;

/** A value with every `${NAME:-default}` replaced by its default. */
const byDefault = (value: unknown): string => String(value).replace(/\$\{[A-Z_]+:-([^}]*)\}/g, "$1");

/** One published port as `host address:host port:container port`, in every form Compose accepts. */
const address = (port: Port): string => {
  if (typeof port !== "object") return byDefault(port);
  const protocol = port.protocol && port.protocol !== "tcp" ? `/${port.protocol}` : "";
  const mode = port.mode && port.mode !== "ingress" ? ` mode ${port.mode}` : "";
  return `${byDefault(port.host_ip ?? "")}:${byDefault(port.published ?? "")}:${port.target}${protocol}${mode}`;
};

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

describe("dev-services/compose.yml", () => {
  it("is complete in itself: no include and no extends", () => {
    expect(file.include).toBeUndefined();
    for (const [name, s] of Object.entries(services)) expect(s.extends, name).toBeUndefined();
  });

  it("gives WordPress the container name the development hook looks for", () => {
    expect(byDefault(services.wordpress.container_name)).toBe(LOCAL_WORDPRESS.containerName);
  });

  it("gives WordPress the port, the address and the user the development hook looks for", () => {
    const published = services.wordpress.ports?.map((p) => address(p).split(":").slice(-2).join(":"));
    expect(published).toEqual([`${new URL(LOCAL_WORDPRESS.siteUrl).port}:80`]);
    expect(byDefault(services.wordpress.environment?.WP_DEV_URL)).toBe(LOCAL_WORDPRESS.siteUrl);
    expect(services.wordpress.environment?.WP_DEV_ADMIN_USER).toBe(LOCAL_WORDPRESS.adminUser);
  });

  it("starts the pinned database and the image it builds itself", () => {
    const images = Object.fromEntries(Object.entries(services).map(([name, s]) => [name, byDefault(s.image)]));
    expect(images).toEqual({ "wordpress-db": MARIADB, wordpress: "cinatra-wordpress-dev:6.9-php8.3" });
  });

  it("publishes only the known ports, on the loopback interface", () => {
    const published = Object.entries(services).flatMap(([name, s]) => (s.ports ?? []).map((p) => [name, address(p)]));
    expect(published).toEqual([
      ["wordpress-db", "127.0.0.1:3307:3306"],
      ["wordpress", "127.0.0.1:8080:80"],
    ]);
    for (const [name, s] of Object.entries(services)) expect(s.network_mode, name).toBeUndefined();
  });

  it("lets WordPress, the service that calls Cinatra, reach the host", () => {
    expect(services.wordpress.extra_hosts).toContain("host.docker.internal:host-gateway");
    expect(byDefault(services.wordpress.environment?.CINATRA_BASE_URL)).toBe("http://host.docker.internal:3000");
  });
});

describe("the pins of the WordPress image", () => {
  const dockerfile = read("wordpress/Dockerfile");

  it("builds from the pinned base images", () => {
    const from = [...dockerfile.matchAll(/^(?:FROM|COPY --from=)\s*(\S+)/gm)].map((m) => m[1]);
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
    for (const { url, version } of [mcpAdapter, enableAbilitiesForMcp, wpCli]) expect(url).toContain(version);
  });

  it("uses the same pins in the Dockerfile", () => {
    expect(defaults(dockerfile, /^ARG ([A-Z0-9_]+)=(\S+)$/gm)).toEqual(PINS);
  });

  it("uses the same pins in the entrypoint", () => {
    expect(defaults(read("wordpress/entrypoint.sh"), /^([A-Z_]+_(?:VERSION|SHA256))="\$\{\1:-([^}]*)\}"$/gm)).toEqual(PINS);
  });

  it("uses the same versions in the build arguments", () => {
    const { MCP_ADAPTER_VERSION, EAFM_VERSION, WP_CLI_VERSION } = PINS;
    expect(services.wordpress.build?.args).toEqual({ MCP_ADAPTER_VERSION, EAFM_VERSION, WP_CLI_VERSION });
  });
});
