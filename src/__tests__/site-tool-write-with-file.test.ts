// cinatra#4893: `wordpress_site_tool_write_with_file` hands one stored picture
// to the site and passes its media id in the ability's arguments, in one call.
// The model sends a reference; the host gives the connector the bytes.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SiteToolRow, SiteToolsListPage } from "@cinatra-ai/sdk-extensions";

import {
  createWordPressPrimitiveHandlers,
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
  rawAnnotations: {},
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
const invokeSiteTool = vi.fn();
const mediaExists = vi.fn();
const kept = new Map<string, unknown>();
const uploadedFiles = {
  get: async (key: string) => (kept.get(key) as never) ?? null,
  set: async (key: string, value: unknown) => void kept.set(key, value),
  delete: async (key: string) => void kept.delete(key),
};

function bind(over: Record<string, unknown> = {}) {
  _resetWordPressDepsForTests();
  registerWordPressConnector({
    listSiteTools,
    requireInstanceWriteAuthority,
    readStoredFile,
    uploadMedia,
    invokeSiteTool,
    mediaExists,
    uploadedFiles,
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
  kept.clear();
  mediaExists.mockReset().mockResolvedValue(true);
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
  invokeSiteTool.mockReset().mockImplementation(step("write", { post_id: 7 }));
  bind();
});

describe(TOOL, () => {
  it("uploads the referenced file after every check, then writes once with its media id", async () => {
    await expect(call()).resolves.toEqual({
      post_id: 7,
      uploadedFile: { mediaId: 41, sourceUrl: "https://example.com/a.png" },
    });
    expect(order).toEqual(["authority", "list", "read", "upload", "write"]);
    expect(kept.size).toBe(0);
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
    expect(invokeSiteTool).toHaveBeenCalledTimes(1);
    expect(invokeSiteTool).toHaveBeenCalledWith({
      toolName: "ewpa/create-post",
      args: { title: "A title", content: "<p>Text</p>", featured_media: 41 },
      instanceId: "wp-1",
      serverId: "srv-1",
    });
  });

  it("takes the ability's arguments as JSON text too", async () => {
    const { args, ...rest } = INPUT;
    await call({ ...rest, argsJson: JSON.stringify(args) });
    expect(invokeSiteTool.mock.calls[0]![0].args).toEqual({ ...args, featured_media: 41 });
  });

  it("says that the file is on the site, with its id, when the write fails after the upload", async () => {
    invokeSiteTool.mockRejectedValue(new Error("the site refused the post"));
    const error = await call().then(() => null, (e: Error) => e);
    expect(error?.message).toBe(
      "The file of pic-1 is on the site as media 41 (https://example.com/a.png). " +
        "The call of ewpa/create-post did not succeed: the site refused the post",
    );
    expect(uploadMedia).toHaveBeenCalledTimes(1);
  });

  it("uses the file that is already on the site in the next call, and forgets it after a write that succeeded", async () => {
    invokeSiteTool.mockRejectedValueOnce(new Error("the site refused the post"));
    await expect(call()).rejects.toThrow(/is on the site as media 41/);
    await expect(call()).resolves.toMatchObject({ post_id: 7, uploadedFile: { mediaId: 41 } });
    expect(uploadMedia).toHaveBeenCalledTimes(1);
    expect(mediaExists).toHaveBeenCalledWith({ instanceId: "wp-1", mediaId: 41 });
    // The next post is a new write with its own file.
    await call();
    expect(uploadMedia).toHaveBeenCalledTimes(2);
  });

  it("keeps the uploaded file per site, item and version", async () => {
    invokeSiteTool.mockRejectedValueOnce(new Error("no"));
    await expect(call()).rejects.toThrow();
    await call({ ...INPUT, representationRevisionId: "pic-1-rev-3" });
    expect(uploadMedia).toHaveBeenCalledTimes(2);
  });

  it("uploads again when the file was removed from the site in between", async () => {
    invokeSiteTool.mockRejectedValueOnce(new Error("no"));
    await expect(call()).rejects.toThrow();
    mediaExists.mockResolvedValue(false);
    await call();
    expect(uploadMedia).toHaveBeenCalledTimes(2);
  });

  it("still writes when the uploaded file cannot be remembered", async () => {
    bind({ uploadedFiles: { ...uploadedFiles, set: async () => { throw new Error("no store"); } } });
    await expect(call()).resolves.toMatchObject({ post_id: 7 });
  });

  it.each([
    ["the person may not write to the site", () => requireInstanceWriteAuthority.mockRejectedValue(new Error("not entitled")), {}, /not entitled/],
    ["the site's policy denies the ability", () => listSiteTools.mockResolvedValue({ tools: [row({ policyStatus: "denied" })], catalogRevision: "r" }), {}, /not allowed for this site/],
    ["the ability is not in the catalog", () => listSiteTools.mockResolvedValue({ tools: [], catalogRevision: "r" }), {}, /exactly one row/],
    ["the site marks the ability as destructive", () => listSiteTools.mockResolvedValue({ tools: [row({ derivedClass: "destructive" })], catalogRevision: "r" }), {}, /destructive/],
    ["two servers offer the ability", () => listSiteTools.mockResolvedValue({ tools: [row(), row({ serverId: "srv-2" })], catalogRevision: "r" }), {}, /exactly one row/],
    ["the ability has no such argument", () => {}, { fileArgument: "picture" }, /has no argument "picture"/],
    ["the argument is already given", () => {}, { args: { featured_media: 3 } }, /already names "featured_media"/],
    ["the site is not known", () => {}, { instanceId: "wp-9" }, /instance not found/],
    ["the ability changes an existing post", () => {}, { toolName: "ewpa/update-post" }, /cannot take a file/],
    ["the host refuses the file", () => readStoredFile.mockRejectedValue(new Error("The stored file cannot be read: it is 9 bytes large, and the limit is 5 bytes.")), {}, /limit is 5 bytes/],
  ])("uploads and writes nothing when %s", async (_name, arrange, over, sentence) => {
    arrange();
    await expect(call({ ...INPUT, ...over })).rejects.toThrow(sentence);
    expect(uploadMedia).not.toHaveBeenCalled();
    expect(invokeSiteTool).not.toHaveBeenCalled();
  });

  it("writes nothing when the upload fails", async () => {
    uploadMedia.mockRejectedValue(new Error("Unable to upload"));
    await expect(call()).rejects.toThrow(
      "The file of pic-1 was not uploaded to the site, and nothing was written: Unable to upload",
    );
    expect(invokeSiteTool).not.toHaveBeenCalled();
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
