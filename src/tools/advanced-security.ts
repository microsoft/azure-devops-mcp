// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { IncomingMessage } from "http";
import { PassThrough, Transform } from "stream";
import { pipeline } from "stream/promises";
import { createGunzip } from "zlib";
import { WebApi } from "azure-devops-node-api";
import { AlertType, AlertValidityStatus, Confidence, Severity, State } from "azure-devops-node-api/interfaces/AlertInterfaces.js";
import { z } from "zod";
import { getEnumKeys, mapStringArrayToEnum, mapStringToEnum } from "../utils.js";

const ADVSEC_TOOLS = {
  get_alerts: "advsec_get_alerts",
  get_alert_details: "advsec_get_alert_details",
  download_sarif: "advsec_download_sarif",
  list_draft_alerts: "advsec_list_draft_alerts",
  submit_triage_signals: "advsec_submit_triage_signals",
};

const PREVIEW_API_VERSION = "7.2-preview.1";
const MAX_SARIF_BYTES = 8 * 1024 * 1024;
const requiredString = z.string().trim().min(1);
const positiveId = z.coerce.number().int().positive();
const jsonObject = z.record(z.string(), z.unknown());
const triageSubmissionSchema = z
  .object({
    contractVersion: z.literal("forge.triage.submission/v1").default("forge.triage.submission/v1"),
    module: z.object({
      name: requiredString.max(64),
      version: requiredString.max(64),
      runId: requiredString.max(128),
    }),
    assessments: z
      .array(
        z.object({
          alertId: positiveId,
          gitRef: requiredString.startsWith("refs/heads/").min(12).describe("Canonical branch ref, such as refs/heads/main."),
          assessmentId: requiredString.max(128).optional(),
          commitId: requiredString.max(512).optional(),
          externalReferenceId: requiredString.max(128).optional(),
          evaluatedAt: z.iso.datetime().describe("UTC evaluation timestamp, ending in Z."),
          processingState: requiredString.max(32),
          classification: requiredString.max(32),
          severity: z.object({
            rating: requiredString.max(32),
            system: requiredString.max(32),
            score: z.number().min(-99999.9999).max(99999.9999).optional(),
          }),
          attackPath: requiredString.max(32),
          disposition: requiredString.describe("Provider-recommended disposition: Unknown, Fix, NoFix, or Inconclusive."),
          urgency: requiredString.describe("Provider-assessed urgency: Unknown, Immediate, Accelerated, Routine, Deferred, or NotApplicable."),
          decisionEvidence: z
            .array(
              z.object({
                axis: requiredString.max(128),
                evidenceIds: z.array(requiredString.max(128)).max(50),
                reasonCode: requiredString.max(128),
              })
            )
            .max(50),
          missingEvidence: z.array(z.unknown().refine((value) => value !== null, "Evidence cannot be null.")).max(50),
          providerExtensions: jsonObject,
        })
      )
      .min(1)
      .max(100),
  })
  .superRefine((submission, context) => {
    const targets = new Set<string>();
    submission.assessments.forEach((assessment, index) => {
      const target = JSON.stringify([assessment.alertId, assessment.gitRef]);
      if (targets.has(target)) {
        context.addIssue({ code: "custom", message: "Duplicate alert and Git ref target.", path: ["assessments", index] });
      }
      targets.add(target);
      if (Buffer.byteLength(JSON.stringify(assessment.providerExtensions), "utf8") > 32 * 1024 || Buffer.byteLength(JSON.stringify(assessment), "utf8") > 64 * 1024) {
        context.addIssue({ code: "custom", message: "Assessment exceeds 64 KiB or provider extensions exceed 32 KiB.", path: ["assessments", index] });
      }
    });
    if (Buffer.byteLength(JSON.stringify(submission, null, 2), "utf8") > 8 * 1024 * 1024) {
      context.addIssue({ code: "custom", message: "Submission exceeds 8 MiB." });
    }
  });

async function readSarif(message: IncomingMessage): Promise<string> {
  const encoding = message.headers["content-encoding"]?.toLowerCase();
  if (encoding && encoding !== "gzip" && encoding !== "identity") {
    message.destroy();
    throw new Error(`Unsupported SARIF content encoding: ${encoding}`);
  }
  let compressedBytes = 0;
  const limitInput = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      compressedBytes += chunk.length;
      callback(compressedBytes > MAX_SARIF_BYTES ? new Error("SARIF download exceeds the 8 MiB compressed limit.") : null, chunk);
    },
  });
  const chunks: Buffer[] = [];
  let bytes = 0;
  await pipeline(
    message,
    limitInput,
    encoding === "gzip" ? createGunzip() : new PassThrough(),
    async (source: AsyncIterable<Buffer>) => {
      for await (const chunk of source) {
        bytes += chunk.length;
        if (bytes > MAX_SARIF_BYTES) {
          throw new Error("SARIF report exceeds the 8 MiB decompressed limit.");
        }
        chunks.push(chunk);
      }
    },
    { signal: AbortSignal.timeout(60_000) }
  );
  const text = Buffer.concat(chunks, bytes).toString("utf8");
  JSON.parse(text);
  return text;
}

function triageToolError(operation: string, error: unknown) {
  return {
    content: [{ type: "text" as const, text: `Error ${operation}: ${error instanceof Error ? error.message : "Unknown error occurred"}` }],
    isError: true,
  };
}

function configureAdvSecTools(server: McpServer, _: () => Promise<string>, connectionProvider: () => Promise<WebApi>) {
  const getAlertsTool = server.tool(
    ADVSEC_TOOLS.get_alerts,
    "Retrieve Advanced Security alerts for a repository. Results are scoped to the specified project and repository. Branch filters (onlyDefaultBranch, ref) apply only to code, dependency, and license alerts; they are not applicable to secret alerts and are ignored by the service, so they neither include nor exclude secrets. To narrow secret alerts by confidence, pass a single 'confidenceLevels' value ('High' or 'Other'); selecting every level is treated as no confidence filter.",
    {
      project: z.string().describe("The name or ID of the Azure DevOps project."),
      repository: z.string().describe("The name or ID of the repository to get alerts for."),
      alertType: z
        .enum(getEnumKeys(AlertType) as [string, ...string[]])
        .optional()
        .describe("Filter alerts by type. If not specified, returns all alert types."),
      states: z
        .array(z.enum(getEnumKeys(State) as [string, ...string[]]))
        .optional()
        .describe("Filter alerts by state. If not specified, returns alerts in any state."),
      severities: z
        .array(z.enum(getEnumKeys(Severity) as [string, ...string[]]))
        .optional()
        .describe("Filter alerts by severity level. If not specified, returns alerts at any severity."),
      ruleId: z.string().optional().describe("Filter alerts by rule ID."),
      ruleName: z.string().optional().describe("Filter alerts by rule name."),
      toolName: z.string().optional().describe("Filter alerts by tool name."),
      ref: z
        .string()
        .optional()
        .describe(
          "Filter non-secret alerts by git reference (branch), e.g. 'refs/heads/main'. When omitted and onlyDefaultBranch is true, only alerts on the default branch are returned. Not applicable to secret alerts and ignored by this tool when alertType is 'Secret'. When alertType is unspecified, this filter is still sent and may exclude secret alerts from the results; query alertType 'Secret' separately to retrieve all secrets."
        ),
      onlyDefaultBranch: z
        .boolean()
        .optional()
        .describe(
          "For non-secret alerts: if true (the service default when omitted) only return alerts found on the default branch; if false, return alerts from all branches. Ignored when 'ref' is provided. Not applicable to secret alerts and ignored by this tool when alertType is 'Secret'. When alertType is unspecified, this filter is still sent and may exclude secret alerts from the results; query alertType 'Secret' separately to retrieve all secrets."
        ),
      confidenceLevels: z
        .array(z.enum(getEnumKeys(Confidence) as [string, ...string[]]))
        .optional()
        .describe(
          "Only applicable to secret alerts. Accepted values are 'High' and 'Other'. Pass a single value (e.g. ['High']) to narrow secrets to that confidence level. Leave unset to return secrets without a confidence filter. Do not select both levels to widen results: the Alerts service does not accept a multi-value confidence filter and would return no alerts, so this tool treats an all-levels selection as no filter and omits it."
        ),
      validity: z
        .array(z.enum(getEnumKeys(AlertValidityStatus) as [string, ...string[]]))
        .optional()
        .describe(
          "Only applicable to secret alerts. If omitted, alerts of all validity statuses are returned (no validity filter is applied). Filtering by validity may return fewer alerts than 'top'; use the continuation token to fetch any remaining alerts."
        ),
      top: z.coerce.number().optional().default(100).describe("Maximum number of alerts to return. Defaults to 100."),
      orderBy: z.enum(["id", "firstSeen", "lastSeen", "fixedOn", "severity"]).optional().default("severity").describe("Order results by specified field. Defaults to 'severity'."),
      continuationToken: z.string().optional().describe("Continuation token for pagination."),
    },
    async ({ project, repository, alertType, states, severities, ruleId, ruleName, toolName, ref, onlyDefaultBranch, confidenceLevels, validity, top, orderBy, continuationToken }) => {
      try {
        const connection = await connectionProvider();
        const alertApi = await connection.getAlertApi();

        const normalizedAlertType = alertType?.toLowerCase();
        // "onlyDefaultBranch" and "ref" are not applicable to secret alerts (secrets are not
        // branch-scoped and carry a null gitRef). Forwarding them for a secret-only query diverges
        // from the REST API / Advanced Security UI and can incorrectly return no alerts, so only
        // include them when the query is not restricted to secret alerts.
        const isSecretOnly = normalizedAlertType === "secret";
        // "confidenceLevels" and "validity" only apply to secret alerts, so include them whenever
        // the result set can contain secrets (an explicit "secret" type or no type filter at all).
        const canIncludeSecrets = !alertType || isSecretOnly;

        // The Alerts service does not accept the multi-value (comma-serialized) confidence filter
        // that the SDK emits: selecting every level (e.g. both "High" and "Other") returns zero
        // alerts, and it is a no-op filter regardless. Only forward confidenceLevels when it
        // narrows the result to a proper subset (a single level); otherwise omit it so secrets are
        // returned without a confidence filter instead of an empty set.
        const confidenceLevelValues = confidenceLevels ? mapStringArrayToEnum(confidenceLevels, Confidence) : [];
        const narrowsByConfidence = confidenceLevelValues.length > 0 && confidenceLevelValues.length < getEnumKeys(Confidence).length;

        const criteria = {
          ...(alertType && { alertType: mapStringToEnum(alertType, AlertType) }),
          ...(states && { states: mapStringArrayToEnum(states, State) }),
          ...(severities && { severities: mapStringArrayToEnum(severities, Severity) }),
          ...(ruleId && { ruleId }),
          ...(ruleName && { ruleName }),
          ...(toolName && { toolName }),
          ...(!isSecretOnly && ref && { ref }),
          ...(!isSecretOnly && onlyDefaultBranch !== undefined && { onlyDefaultBranch }),
          ...(canIncludeSecrets && narrowsByConfidence && { confidenceLevels: confidenceLevelValues }),
          ...(canIncludeSecrets && validity && { validity: mapStringArrayToEnum(validity, AlertValidityStatus) }),
        };

        const result = await alertApi.getAlerts(
          project,
          repository,
          top,
          orderBy,
          criteria,
          undefined, // expand parameter
          continuationToken
        );

        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";

        return {
          content: [
            {
              type: "text",
              text: `Error fetching Advanced Security alerts: ${errorMessage}`,
            },
          ],
          isError: true,
        };
      }
    }
  );
  getAlertsTool.update({ title: "List Advanced Security alerts" });

  const getAlertDetailsTool = server.tool(
    ADVSEC_TOOLS.get_alert_details,
    "Get detailed information about a specific Advanced Security alert.",
    {
      project: z.string().describe("The name or ID of the Azure DevOps project."),
      repository: z.string().describe("The name or ID of the repository containing the alert."),
      alertId: z.coerce.number().min(1).describe("The ID of the alert to retrieve details for."),
      ref: z.string().optional().describe("Git reference (branch) to filter the alert."),
    },
    async ({ project, repository, alertId, ref }) => {
      try {
        const connection = await connectionProvider();
        const alertApi = await connection.getAlertApi();

        const result = await alertApi.getAlert(
          project,
          alertId,
          repository,
          ref,
          undefined // expand parameter
        );

        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";

        return {
          content: [
            {
              type: "text",
              text: `Error fetching alert details: ${errorMessage}`,
            },
          ],
          isError: true,
        };
      }
    }
  );
  getAlertDetailsTool.update({ title: "Get Advanced Security alert details" });

  const downloadSarifTool = server.tool(
    ADVSEC_TOOLS.download_sarif,
    "Download the original SARIF JSON for an AI Code submission. Calls an undocumented preview API with the existing caller's authentication; repository permissions and AI Code enablement still apply. Returns decompressed JSON, not a local file. Compressed and decompressed content are each limited to 8 MiB.",
    { submissionId: positiveId.describe("The SARIF submission ID, not an alert ID.") },
    async ({ submissionId }) => {
      try {
        const connection = await connectionProvider();
        const alertApi = await connection.getAlertApi();
        const route = await alertApi.vsoClient.getVersioningData(PREVIEW_API_VERSION, "Alert", "48874bf3-1780-4327-aa75-8f403583d71f", { submissionId });
        if (!route.requestUrl) throw new Error("The SARIF download API location is unavailable.");
        const response = await alertApi.http.get(route.requestUrl, { Accept: alertApi.createAcceptHeader("application/octet-stream", route.apiVersion) });
        if (response.message.statusCode !== 200) {
          response.message.destroy();
          throw new Error(`SARIF download returned HTTP ${response.message.statusCode ?? "unknown"}.`);
        }
        return { content: [{ type: "text" as const, text: await readSarif(response.message) }] };
      } catch (error) {
        return triageToolError("downloading SARIF", error);
      }
    }
  );
  downloadSarifTool.update({ title: "Download AI Code SARIF" });

  const listDraftAlertsTool = server.tool(
    ADVSEC_TOOLS.list_draft_alerts,
    "List one page of draft AI Code alerts in a project and repository using an undocumented preview API. Existing repository permissions and feature flags apply; scoped tokens may be rejected by the service. Returns alerts and continuationToken; pass the token to retrieve the next page. Without ref or sarifSubmissionId, the service returns default-branch alerts.",
    {
      project: requiredString.describe("The Azure DevOps project name or ID."),
      repository: requiredString.describe("The repository name or ID."),
      top: positiveId.max(5000).default(100).describe("Maximum page size, from 1 to 5,000; defaults to 100."),
      orderBy: z.enum(["id", "firstSeen", "lastSeen", "fixedOn", "severity"]).default("id"),
      continuationToken: z.string().min(1).optional().describe("Token returned by the preceding page; forwarded without modification."),
      sarifSubmissionId: positiveId.optional().describe("Filter by SARIF submission; requires the service's submission-filter flag."),
      ref: requiredString.optional().describe("Branch name or ref, such as refs/heads/main."),
      alertIds: z.array(positiveId).min(1).max(100).optional().describe("Filter by up to 100 alert IDs. Requires ref."),
    },
    async ({ project, repository, top, orderBy, continuationToken, sarifSubmissionId, ref, alertIds }) => {
      try {
        if (alertIds && !ref) throw new Error("ref is required when alertIds are provided.");
        const connection = await connectionProvider();
        const alertApi = await connection.getAlertApi();
        const route = await alertApi.vsoClient.getVersioningData(
          PREVIEW_API_VERSION,
          "Alert",
          "8e91b5ef-7ebb-4e1a-86b0-63874a329be0",
          { project, repository },
          { top, orderBy, continuationToken, sarifSubmissionId, ref, alertIds: alertIds?.join(",") }
        );
        if (!route.requestUrl) throw new Error("The draft alerts API location is unavailable.");
        const response = await alertApi.rest.get<unknown>(route.requestUrl, alertApi.createRequestOptions("application/json", route.apiVersion));
        if (response.statusCode !== 200) throw new Error(`Draft alerts returned HTTP ${response.statusCode}.`);
        const page = z.union([z.array(z.unknown()), z.object({ value: z.array(z.unknown()) })]).parse(response.result);
        const headers = z.object({ "x-ms-continuationtoken": z.string().optional() }).parse(response.headers);
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  alerts: Array.isArray(page) ? page : page.value,
                  continuationToken: headers["x-ms-continuationtoken"] ?? null,
                },
                null,
                2
              ),
            },
          ],
        };
      } catch (error) {
        return triageToolError("listing draft alerts", error);
      }
    }
  );
  listDraftAlertsTool.update({ title: "List draft AI Code alerts" });

  const submitTriageSignalsTool = server.tool(
    ADVSEC_TOOLS.submit_triage_signals,
    "Submit a batch of 1 to 100 provider triage assessments for durable admission through an undocumented preview API. Requires the service's permitted publisher identity or enabled Manage Alerts permission path, plus existing repository permissions and feature flags. Returns the HTTP 202 admission receipt, not completed processing. Do not retry automatically: a repeated call can create a second submission.",
    {
      project: requiredString.describe("The Azure DevOps project name or ID."),
      repository: requiredString.describe("The repository name or ID."),
      submission: triageSubmissionSchema.describe(
        "Provider-neutral triage batch. Each alert and Git ref target must be unique. Maximum body size is 8 MiB; assessments are limited to 64 KiB each and provider extensions to 32 KiB."
      ),
    },
    async ({ project, repository, submission }) => {
      try {
        const validatedSubmission = triageSubmissionSchema.parse(submission);
        const connection = await connectionProvider();
        const alertApi = await connection.getAlertApi();
        const route = await alertApi.vsoClient.getVersioningData(PREVIEW_API_VERSION, "Alert", "9e073baf-8ccb-4f3d-baed-4c7a46398970", { project, repository });
        if (!route.requestUrl) throw new Error("The triage submission API location is unavailable.");
        const response = await alertApi.rest.create<unknown>(route.requestUrl, validatedSubmission, alertApi.createRequestOptions("application/json", route.apiVersion));
        if (response.statusCode !== 202) throw new Error(`Triage submission returned HTTP ${response.statusCode}; expected 202.`);
        const receipt = z
          .object({ submissionId: z.number().int().positive(), assessmentCount: z.number().int().min(1).max(100) })
          .passthrough()
          .parse(response.result);
        return { content: [{ type: "text" as const, text: JSON.stringify(receipt, null, 2) }] };
      } catch (error) {
        return triageToolError("submitting triage signals", error);
      }
    }
  );
  submitTriageSignalsTool.update({ title: "Submit triage assessments" });
}

export { ADVSEC_TOOLS, configureAdvSecTools };
