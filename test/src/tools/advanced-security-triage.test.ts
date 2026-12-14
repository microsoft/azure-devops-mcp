// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { IncomingMessage } from "http";
import { Socket } from "net";
import { gzipSync } from "zlib";
import { getBearerHandler, WebApi } from "azure-devops-node-api";
import { AlertApi } from "azure-devops-node-api/AlertApi";
import { HttpClientResponse } from "typed-rest-client/HttpClient";
import { z } from "zod";
import { configureAdvSecTools } from "../../../src/tools/advanced-security";

const target = { project: "test project", repository: "test/repo" };
const assessment = {
  alertId: 42,
  gitRef: "refs/heads/main",
  evaluatedAt: "2026-12-10T10:00:00Z",
  processingState: "complete",
  classification: "truePositive",
  severity: { rating: "high", system: "CVSS", score: 8.1 },
  attackPath: "present",
  disposition: "Fix",
  urgency: "Routine",
  decisionEvidence: [{ axis: "classification", evidenceIds: ["evidence-1"], reasonCode: "verified" }],
  missingEvidence: [],
  providerExtensions: { evidence: { confirmed: true } },
};
const submission = { module: { name: "triage-provider", version: "1", runId: "run-1" }, assessments: [assessment] };
const textResult = z.object({ content: z.array(z.object({ type: z.literal("text"), text: z.string() })), isError: z.boolean().optional() });

describe("Advanced Security triage tools over MCP", () => {
  let server: McpServer;
  let client: Client;
  let alertApi: AlertApi;
  let connectionProvider: jest.MockedFunction<() => Promise<WebApi>>;

  beforeEach(async () => {
    const connection = new WebApi("https://dev.azure.com/test-org", getBearerHandler("test-token"));
    alertApi = new AlertApi("https://advsec.dev.azure.com/test-org", [connection.authHandler]);
    jest.spyOn(connection, "getAlertApi").mockResolvedValue(alertApi);
    jest.spyOn(alertApi.vsoClient, "beginGetLocation").mockImplementation(async (_area, id) => {
      const routeTemplates: Record<string, string> = {
        "48874bf3-1780-4327-aa75-8f403583d71f": "_apis/alert/sarifs/download/{submissionId}",
        "8e91b5ef-7ebb-4e1a-86b0-63874a329be0": "{project}/_apis/alert/repositories/{repository}/draftAlerts",
        "9e073baf-8ccb-4f3d-baed-4c7a46398970": "{project}/_apis/alert/repositories/{repository}/triage/signals",
      };
      return {
        area: "Alert",
        id,
        resourceName: "test",
        routeTemplate: routeTemplates[id],
        minVersion: "7.2",
        maxVersion: "7.2",
        releasedVersion: "0.0",
        resourceVersion: 1,
      };
    });
    jest.spyOn(alertApi.rest, "get").mockResolvedValue({ statusCode: 200, result: { value: [{ alertId: 42 }] }, headers: {} });
    jest.spyOn(alertApi.rest, "create").mockResolvedValue({ statusCode: 202, result: { submissionId: 123, assessmentCount: 1 }, headers: {} });
    jest.spyOn(alertApi.http, "get");
    connectionProvider = jest.fn().mockResolvedValue(connection);
    server = new McpServer({ name: "triage-test", version: "1.0.0" });
    client = new Client({ name: "triage-client", version: "1.0.0" });
    configureAdvSecTools(server, async () => "test-token", connectionProvider);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  });

  afterEach(async () => {
    try {
      await client.close();
    } finally {
      await server.close();
      jest.restoreAllMocks();
    }
  });

  function mockDownload(body: Buffer, statusCode = 200, encoding: string | undefined = "gzip") {
    const message = new IncomingMessage(new Socket());
    message.statusCode = statusCode;
    if (encoding) message.headers["content-encoding"] = encoding;
    message.push(body);
    message.push(null);
    jest.mocked(alertApi.http.get).mockResolvedValue(new HttpClientResponse(message));
    return message;
  }

  async function call(name: string, args: Record<string, unknown>) {
    return textResult.parse(await client.callTool({ name, arguments: args }));
  }

  it("downloads and decompresses SARIF using the authenticated Alert API and negotiated preview version", async () => {
    const sarif = JSON.stringify({ version: "2.1.0", runs: [{ tool: { driver: { name: "AI Code Scanning" } } }] });
    mockDownload(gzipSync(sarif));
    const result = await call("advsec_download_sarif", { submissionId: "123" });
    expect(result.isError).not.toBe(true);
    expect(result.content[0].text).toBe(sarif);
    expect(alertApi.http.get).toHaveBeenCalledWith("https://advsec.dev.azure.com/test-org/_apis/alert/sarifs/download/123", { Accept: expect.stringContaining("api-version=7.2-preview.1") });
  });

  it("accepts uncompressed JSON when no content encoding is present", async () => {
    mockDownload(Buffer.from('{"version":"2.1.0","runs":[]}'), 200, "");
    expect((await call("advsec_download_sarif", { submissionId: 123 })).isError).not.toBe(true);
  });

  it.each([401, 403, 404, 500])("surfaces HTTP %i and closes the failed download stream", async (statusCode) => {
    const message = mockDownload(Buffer.from("error"), statusCode);
    const result = await call("advsec_download_sarif", { submissionId: 123 });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(`HTTP ${statusCode}`);
    expect(message.destroyed).toBe(true);
  });

  it.each([
    ["gzip", Buffer.from("not gzip")],
    ["gzip", gzipSync("not JSON")],
    ["br", Buffer.from("{}")],
    ["gzip", gzipSync(JSON.stringify({ report: "x".repeat(8 * 1024 * 1024) }))],
    ["identity", Buffer.alloc(8 * 1024 * 1024 + 1)],
  ])("rejects corrupt, unsupported, or oversized SARIF (%s)", async (encoding, body) => {
    const message = mockDownload(body, 200, encoding);
    expect((await call("advsec_download_sarif", { submissionId: 123 })).isError).toBe(true);
    expect(message.destroyed).toBe(true);
  });

  it("propagates a failed source stream instead of hanging or returning partial SARIF", async () => {
    const message = new IncomingMessage(new Socket());
    message.statusCode = 200;
    message.headers["content-encoding"] = "gzip";
    jest.mocked(alertApi.http.get).mockResolvedValue(new HttpClientResponse(message));
    setImmediate(() => message.destroy(new Error("download interrupted")));
    const result = await call("advsec_download_sarif", { submissionId: 123 });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("download interrupted");
  });

  it("preserves paging headers, encodes route values, and forwards draft-alert filters", async () => {
    jest.mocked(alertApi.rest.get).mockResolvedValue({
      statusCode: 200,
      result: { value: [{ alertId: 42 }] },
      headers: { "x-ms-continuationtoken": "next token" },
    });
    const result = await call("advsec_list_draft_alerts", { ...target, ref: "refs/heads/feature", alertIds: [42, 43], sarifSubmissionId: 123, continuationToken: " previous + token " });
    expect(JSON.parse(result.content[0].text)).toEqual({ alerts: [{ alertId: 42 }], continuationToken: "next token" });
    const url = new URL(jest.mocked(alertApi.rest.get).mock.calls[0][0]);
    expect(url.origin).toBe("https://advsec.dev.azure.com");
    expect(url.pathname).toBe("/test-org/test%20project/_apis/alert/repositories/test%2Frepo/draftAlerts");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      top: "100",
      orderBy: "id",
      ref: "refs/heads/feature",
      alertIds: "42,43",
      sarifSubmissionId: "123",
      continuationToken: " previous + token ",
    });
  });

  it("returns a null continuation token on the final page, including empty pages", async () => {
    jest.mocked(alertApi.rest.get).mockResolvedValue({ statusCode: 200, result: [], headers: {} });
    const result = await call("advsec_list_draft_alerts", target);
    expect(JSON.parse(result.content[0].text)).toEqual({ alerts: [], continuationToken: null });
  });

  it.each([
    { statusCode: 404, result: null, headers: {} },
    { statusCode: 200, result: null, headers: {} },
    { statusCode: 200, result: { message: "not a page" }, headers: {} },
  ])("does not return a successful empty list for a missing or malformed draft response", async (response) => {
    jest.mocked(alertApi.rest.get).mockResolvedValue(response);
    expect((await call("advsec_list_draft_alerts", target)).isError).toBe(true);
  });

  it("submits the typed batch once and returns the durable admission receipt", async () => {
    const result = await call("advsec_submit_triage_signals", { ...target, submission });
    expect(result.isError).not.toBe(true);
    expect(JSON.parse(result.content[0].text)).toEqual({ submissionId: 123, assessmentCount: 1 });
    expect(alertApi.rest.create).toHaveBeenCalledTimes(1);
    expect(alertApi.rest.create).toHaveBeenCalledWith(
      "https://advsec.dev.azure.com/test-org/test%20project/_apis/alert/repositories/test%2Frepo/triage/signals",
      { ...submission, contractVersion: "forge.triage.submission/v1" },
      { acceptHeader: expect.stringContaining("api-version=7.2-preview.1") }
    );
  });

  it.each([
    { statusCode: 200, result: { submissionId: 123, assessmentCount: 1 }, headers: {} },
    { statusCode: 404, result: null, headers: {} },
    { statusCode: 202, result: null, headers: {} },
    { statusCode: 202, result: {}, headers: {} },
  ])("rejects a missing or unexpected admission receipt without retrying", async (response) => {
    jest.mocked(alertApi.rest.create).mockResolvedValue(response);
    expect((await call("advsec_submit_triage_signals", { ...target, submission })).isError).toBe(true);
    expect(alertApi.rest.create).toHaveBeenCalledTimes(1);
  });

  it("surfaces service permissions and does not retry denied triage submissions", async () => {
    jest.mocked(alertApi.rest.create).mockRejectedValue(new Error("HTTP 403: publisher not permitted"));
    const result = await call("advsec_submit_triage_signals", { ...target, submission });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("publisher not permitted");
    expect(alertApi.rest.create).toHaveBeenCalledTimes(1);
  });

  it("reports unavailable preview routes instead of guessing a URL", async () => {
    jest.mocked(alertApi.vsoClient.beginGetLocation).mockResolvedValue(undefined);
    const result = await call("advsec_list_draft_alerts", target);
    expect(result.isError).toBe(true);
    expect(alertApi.rest.get).not.toHaveBeenCalled();
  });

  it.each([
    ["advsec_download_sarif", { submissionId: 123 }],
    ["advsec_list_draft_alerts", target],
    ["advsec_submit_triage_signals", { ...target, submission }],
  ])("reports a missing %s request URL without calling the service", async (name, args) => {
    jest.spyOn(alertApi.vsoClient, "getVersioningData").mockResolvedValue({ apiVersion: "7.2-preview.1" });
    const result = await call(name, args);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("API location is unavailable");
    expect(alertApi.http.get).not.toHaveBeenCalled();
    expect(alertApi.rest.get).not.toHaveBeenCalled();
    expect(alertApi.rest.create).not.toHaveBeenCalled();
  });

  it("reports an unknown HTTP status for a failed SARIF download", async () => {
    const message = mockDownload(Buffer.from("error"));
    message.statusCode = undefined;
    const result = await call("advsec_download_sarif", { submissionId: 123 });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("HTTP unknown");
  });

  it("rejects triage submissions whose serialized body exceeds 8 MiB", async () => {
    let nested: unknown = 0;
    for (let depth = 0; depth < 1000; depth++) nested = [nested];
    const assessments = Array.from({ length: 5 }, (_, index) => ({ ...assessment, alertId: index + 1, providerExtensions: { nested } }));
    const result = await call("advsec_submit_triage_signals", { ...target, submission: { ...submission, assessments } });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Submission exceeds 8 MiB");
    expect(connectionProvider).not.toHaveBeenCalled();
  });

  it.each([
    ["advsec_submit_triage_signals", { ...target, submission: { ...submission, assessments: [{ ...assessment, missingEvidence: [null] }] } }],
    ["advsec_download_sarif", { submissionId: 0 }],
    ["advsec_download_sarif", { submissionId: 1.5 }],
    ["advsec_list_draft_alerts", { ...target, top: 5001 }],
    ["advsec_list_draft_alerts", { ...target, alertIds: [42] }],
    ["advsec_list_draft_alerts", { ...target, ref: "main", alertIds: Array.from({ length: 101 }, (_, i) => i + 1) }],
    ["advsec_submit_triage_signals", { ...target, submission: { ...submission, assessments: [] } }],
    ["advsec_submit_triage_signals", { ...target, submission: { ...submission, assessments: [assessment, assessment] } }],
    ["advsec_submit_triage_signals", { ...target, submission: { ...submission, assessments: [{ ...assessment, gitRef: "main" }] } }],
    ["advsec_submit_triage_signals", { ...target, submission: { ...submission, assessments: [{ ...assessment, providerExtensions: { data: "x".repeat(32 * 1024) } }] } }],
  ])("rejects invalid %s inputs before connecting", async (name, args) => {
    expect((await call(name, args)).isError).toBe(true);
    expect(connectionProvider).not.toHaveBeenCalled();
  });
});
