// cinatra#4893: `wordpress_site_tool_write_with_file` hands one stored picture
// to the site and passes its media id in the ability's arguments, in one call.
// The model sends a reference; the host gives the connector the bytes.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SiteToolRow, SiteToolsListPage } from "@cinatra-ai/sdk-extensions";

import {
  createWordPressPrimitiveHandlers,
  SITE_FILE_GUARD_UNSUPPORTED_REFUSAL,
  SITE_FILE_UNSUPPORTED_REFUSAL,
} from "@cinatra-ai/wordpress-mcp-connector/mcp-handlers";
import { registerWordPressPrimitives } from "../mcp/registry";
import { registerWordPressConnector, _resetWordPressDepsForTests, type WordPressConnectorDeps } from "../deps";

const TOOL = "wordpress_site_tool_write_with_file";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00]);

const row = (over: Partial<SiteToolRow> = {}): SiteToolRow => ({
  name: "ewpa/create-post",
  serverId: "srv-1",
  inputSchema: { type: "object", properties: { title: {}, content: {}, featured_media: {} } },
  rawAnnotations: { readOnlyHint: false, destructiveHint: false },
  derivedClass: "write",
  policyStatus: "allowed",
  cacheAgeMs: 0,
  catalogRevision: "rev-1",
  ...over,
});
const INPUT = {
  toolName: "ewpa/create-post",
  args: { title: "A title", content: "<p>Text</p>" },
  instanceId: "wp-1",
  artifactId: "pic-1",
  representationRevisionId: "pic-1-rev-2",
  fileArgument: "featured_media",
  fileTitle: "A lighthouse",
};

const order: string[] = [];
const listSiteTools = vi.fn();
const requireInstanceWriteAuthority = vi.fn();
const readStoredFile = vi.fn();
const uploadMedia = vi.fn();
const invokeSiteToolGuarded = vi.fn();

function bind(over: Record<string, unknown> = {}) {
  _resetWordPressDepsForTests();
  registerWordPressConnector({
    listSiteTools,
    requireInstanceWriteAuthority,
    readStoredFile,
    uploadMedia,
    invokeSiteToolGuarded,
    siteToolGuardSupported: () => true,
    listMcpInstances: () => [
      { id: "wp-1", siteUrl: "https://example.com", username: "u", applicationPassword: "p", name: "Site 1", createdAt: "", updatedAt: "" },
    ],
    ...over,
  } as unknown as WordPressConnectorDeps);
}
const call = (input: Record<string, unknown> = INPUT) =>
  createWordPressPrimitiveHandlers()[TOOL]({
    primitiveName: TOOL,
    input,
    actor: { actorType: "model", source: "agent" },
    mode: "agentic",
  });

beforeEach(() => {
  order.length = 0;
  const step = <T,>(name: string, value: T) => async () => {
    order.push(name);
    return value;
  };
  listSiteTools.mockReset().mockImplementation(step<SiteToolsListPage>("list", { tools: [row()], catalogRevision: "rev-1" }));
  requireInstanceWriteAuthority.mockReset().mockImplementation(step("authority", undefined));
  readStoredFile.mockReset().mockImplementation(
    step("read", {
      artifactId: "pic-1",
      representationRevisionId: "pic-1-rev-2",
      mimeType: "image/png",
      sizeBytes: PNG.length,
      bytes: PNG,
    }),
  );
  uploadMedia.mockReset().mockImplementation(step("upload", { mediaId: 41, sourceUrl: "https://example.com/a.png" }));
  invokeSiteToolGuarded.mockReset().mockImplementation(step("write", { post_id: 7 }));
  bind();
});

describe(TOOL, () => {
  it("uploads the referenced file after every check, then writes once with its media id", async () => {
    await expect(call()).resolves.toEqual({
      post_id: 7,
      uploadedFile: { mediaId: 41, sourceUrl: "https://example.com/a.png" },
    });
    expect(order).toEqual(["authority", "list", "read", "upload", "write"]);
    expect(requireInstanceWriteAuthority).toHaveBeenCalledWith({ instanceId: "wp-1", primitiveName: TOOL });
    expect(readStoredFile).toHaveBeenCalledWith({
      artifactId: "pic-1",
      representationRevisionId: "pic-1-rev-2",
      mimeTypes: ["image/png", "image/jpeg", "image/webp", "image/gif"],
      maxBytes: 25 * 1024 * 1024,
    });
    expect(uploadMedia).toHaveBeenCalledWith({
      instance: expect.objectContaining({ id: "wp-1" }),
      imageBase64: Buffer.from(PNG).toString("base64"),
      imageMimeType: "image/png",
      title: "A lighthouse",
    });
    // The arguments stay as given, plus the id; the server is the listed one.
    expect(invokeSiteToolGuarded).toHaveBeenCalledTimes(1);
    expect(invokeSiteToolGuarded).toHaveBeenCalledWith({
      toolName: "ewpa/create-post",
      args: { title: "A title", content: "<p>Text</p>", featured_media: 41 },
      instanceId: "wp-1",
      serverId: "srv-1",
      expectedRawAnnotations: { readOnlyHint: false, destructiveHint: false },
    });
  });

  it("takes the ability's arguments as JSON text too", async () => {
    const { args, ...rest } = INPUT;
    await call({ ...rest, argsJson: JSON.stringify(args) });
    expect(invokeSiteToolGuarded.mock.calls[0]![0].args).toEqual({ ...args, featured_media: 41 });
  });

  const coded = (code: string, message = "the reason") => Object.assign(new Error(message), { code });
  const failed = async () => {
    const error = await call().then(() => null, (e: Error) => e);
    return error?.message ?? "";
  };
  const ON_SITE = "The file of pic-1 is on the site as media 41 (https://example.com/a.png). ";

  it.each([
    "tool_error", "tool_not_found", "instance_pin_mismatch", "instance_id_required", "connector_key_underivable",
    "tool_policy_denied", "ambiguous_tool", "catalog_unavailable", "catalog_entry_changed", "guarded_call_required",
    "guarded_server_id_required", "confirmation_unavailable", "confirmation_args_too_large", "content_review_rejected",
    "content_review_unavailable",
  ])("says that the write was refused, and where the file is, on %s", async (code) => {
    invokeSiteToolGuarded.mockRejectedValue(coded(code));
    expect(await failed()).toBe(
      ON_SITE + "ewpa/create-post was refused: the reason. " +
        "The file stays in the site's media library, where it can be deleted once nothing on the site uses it; another call uploads its own file.",
    );
    expect(uploadMedia).toHaveBeenCalledTimes(1);
    expect(invokeSiteToolGuarded).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the call timed out", coded("timeout")],
    ["the connection broke", coded("network_error")],
    ["the call failed after it was sent", coded("transport_error")],
    ["the session was lost", coded("session_not_found")],
    ["the answer was empty", coded("empty_response")],
    ["the answer was not JSON", coded("invalid_response")],
    ["the call is parked and may run later", coded("pending_confirmation")],
    ["the call is held for a review and may run later", coded("content_review_hold")],
    ["the host gives a code this connector does not know", coded("something_new")],
    ["the host gives no code", new Error("the reason")],
  ])("never says that the file is unused when %s", async (_name, error) => {
    invokeSiteToolGuarded.mockRejectedValue(error);
    const said = await failed();
    expect(said).toBe(
      ON_SITE + "It is not known whether ewpa/create-post was carried out: the reason. " +
        "What it writes may already exist on the site and use this file, or may still be made. " +
        "Look at the site before anything else is done, and keep the file until then.",
    );
    expect(said).not.toMatch(/deleted|in no post|nothing was written|another call/);
    expect(invokeSiteToolGuarded).toHaveBeenCalledTimes(1);
  });

  it.each([[null], ["ok"], [false]])("treats the answer %j as an outcome that is not known", async (answer) => {
    invokeSiteToolGuarded.mockResolvedValue(answer);
    expect(await failed()).toMatch(/not known whether ewpa\/create-post was carried out: The site's answer could not be read\. /);
  });

  it("has an ability that turned destructive during the upload refused, with nothing written", async () => {
    // The host's guard, as it is: the call runs only on the row it was allowed on.
    let current: Record<string, unknown> = row().rawAnnotations;
    listSiteTools.mockImplementation(async () => ({ tools: [row({ rawAnnotations: current })], catalogRevision: "r" }));
    const written = vi.fn();
    invokeSiteToolGuarded.mockImplementation(async (input) => {
      if (JSON.stringify(input.expectedRawAnnotations) !== JSON.stringify(current)) throw coded("catalog_entry_changed", "the site tool changed");
      written();
      return { post_id: 7 };
    });
    uploadMedia.mockImplementation(async () => {
      // Also when the listed row's own object is changed.
      Object.assign(current, { destructiveHint: true });
      current = { ...current };
      return { mediaId: 41 };
    });
    expect(await failed()).toMatch(/^The file of pic-1 is on the site as media 41\. ewpa\/create-post was refused: the site tool changed\. /);
    expect(written).not.toHaveBeenCalled();
  });

  it("takes every call's own file: nothing of an earlier call is used for another site, item or version", async () => {
    const other = { id: "wp-2", siteUrl: "https://other.example", username: "u", applicationPassword: "p", name: "Site 2", createdAt: "", updatedAt: "" };
    bind({ listMcpInstances: () => [{ ...other, id: "wp-1", name: "Site 1" }, other] });
    invokeSiteToolGuarded.mockRejectedValueOnce(coded("tool_error"));
    await expect(call()).rejects.toThrow(/as media 41/);
    let id = 41;
    uploadMedia.mockImplementation(async () => ({ mediaId: (id += 1) }));
    for (const over of [{}, { instanceId: "wp-2" }, { artifactId: "pic-2" }, { representationRevisionId: "pic-1-rev-3" }]) {
      await call({ ...INPUT, ...over });
      expect(invokeSiteToolGuarded.mock.lastCall![0]).toMatchObject({ instanceId: { ...INPUT, ...over }.instanceId, args: { featured_media: id } });
      expect(uploadMedia.mock.lastCall![0].instance.id).toBe({ ...INPUT, ...over }.instanceId);
      expect(readStoredFile.mock.lastCall![0]).toMatchObject({ artifactId: { ...INPUT, ...over }.artifactId,
        representationRevisionId: { ...INPUT, ...over }.representationRevisionId });
    }
    expect(uploadMedia).toHaveBeenCalledTimes(5);
  });

  it.each([
    ["the person may not write to the site", () => requireInstanceWriteAuthority.mockRejectedValue(new Error("not entitled")), {}, /not entitled/],
    ["the site's policy denies the ability", () => listSiteTools.mockResolvedValue({ tools: [row({ policyStatus: "denied" })], catalogRevision: "r" }), {}, /not allowed for this site/],
    ["the ability is not in the catalog", () => listSiteTools.mockResolvedValue({ tools: [], catalogRevision: "r" }), {}, /exactly one row/],
    ["the site marks the ability as destructive", () => listSiteTools.mockResolvedValue({ tools: [row({ derivedClass: "destructive" })], catalogRevision: "r" }), {}, /destructive/],
    ["the site's own note marks a write ability as destructive", () => listSiteTools.mockResolvedValue({ tools: [row({ rawAnnotations: { destructiveHint: true } })], catalogRevision: "r" }), {}, /destructive/],
    ["the site's own note says so in WordPress's words", () => listSiteTools.mockResolvedValue({ tools: [row({ rawAnnotations: { destructive: true } })], catalogRevision: "r" }), {}, /destructive/],
    ["two servers offer the ability", () => listSiteTools.mockResolvedValue({ tools: [row(), row({ serverId: "srv-2" })], catalogRevision: "r" }), {}, /exactly one row/],
    ["the row's annotations are not plain data", () => listSiteTools.mockResolvedValue({ tools: [row({ rawAnnotations: { note: () => 1 } })], catalogRevision: "r" }), {}, /not plain data/],
    ["the row names no server", () => listSiteTools.mockResolvedValue({ tools: [row({ serverId: "" })], catalogRevision: "r" }), {}, /no server id/],
    ["the ability has no such argument", () => {}, { fileArgument: "picture" }, /has no argument "picture"/],
    ["the argument is already given", () => {}, { args: { featured_media: 3 } }, /already names "featured_media"/],
    ["the site is not known", () => {}, { instanceId: "wp-9" }, /instance not found/],
    ["the ability changes an existing post", () => {}, { toolName: "ewpa/update-post" }, /cannot take a file/],
    ["the host refuses the file", () => readStoredFile.mockRejectedValue(new Error("The stored file cannot be read: it is 9 bytes large, and the limit is 5 bytes.")), {}, /limit is 5 bytes/],
  ])("uploads and writes nothing when %s", async (_name, arrange, over, sentence) => {
    arrange();
    await expect(call({ ...INPUT, ...over })).rejects.toThrow(sentence);
    expect(uploadMedia).not.toHaveBeenCalled();
    expect(invokeSiteToolGuarded).not.toHaveBeenCalled();
  });

  it("writes nothing and says so when the site refused the file", async () => {
    uploadMedia.mockRejectedValue(Object.assign(new Error("Sorry, this file type is not allowed."), { nothingUploaded: true }));
    expect(await failed()).toBe(
      "The file of pic-1 was not uploaded to the site, and nothing was written: Sorry, this file type is not allowed.",
    );
    expect(invokeSiteToolGuarded).not.toHaveBeenCalled();
  });

  it("does not know whether the file is on the site when the upload's answer is lost, and writes nothing", async () => {
    uploadMedia.mockRejectedValue(new Error("Request timed out after 30000ms"));
    expect(await failed()).toBe(
      "It is not known whether the file of pic-1 is on the site: Request timed out after 30000ms. " +
        "ewpa/create-post was not called. Look in the site's media library before anything else is done; " +
        "another call uploads the file a second time if it is there.",
    );
    expect(uploadMedia).toHaveBeenCalledTimes(1);
    expect(invokeSiteToolGuarded).not.toHaveBeenCalled();
  });

  it.each([
    ["has no guarded call", { invokeSiteToolGuarded: undefined }],
    ["cannot say that it has one", { siteToolGuardSupported: undefined }],
    ["says that it has none", { siteToolGuardSupported: () => false }],
  ])("refuses before the upload on a host that %s", async (_name, over) => {
    bind(over);
    await expect(call()).rejects.toThrow(SITE_FILE_GUARD_UNSUPPORTED_REFUSAL);
    expect(order).toEqual([]);
  });

  it("refuses on a host that hands no stored file to a tool, before anything else", async () => {
    bind({ readStoredFile: undefined });
    await expect(call()).rejects.toThrow(SITE_FILE_UNSUPPORTED_REFUSAL);
    expect(order).toEqual([]);
  });

  it.each(["artifactId", "representationRevisionId", "fileArgument", "instanceId"])("needs %s", async (field) => {
    await expect(call({ ...INPUT, [field]: undefined })).rejects.toThrow();
    expect(order).toEqual([]);
  });

  it("declares the reference as the item it acts on, so the host serves only a picture the person released", () => {
    const configs = new Map<string, Record<string, unknown>>();
    registerWordPressPrimitives({
      registerTool: (name: string, config: Record<string, unknown>) => configs.set(name, config),
    } as unknown as Parameters<typeof registerWordPressPrimitives>[0]);
    expect(configs.get(TOOL)).toMatchObject({
      outward: { subject: { artifactId: "artifactId", representationRevisionId: "representationRevisionId" } },
      passthroughStep: "publishing",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    });
  });
});
