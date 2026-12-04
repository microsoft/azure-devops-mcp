// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { apiVersion, getEnumKeys, safeEnumConvert } from "../utils.js";
import { WebApi } from "azure-devops-node-api";
import { BuildQueryOrder, DefinitionQueryOrder } from "azure-devops-node-api/interfaces/BuildInterfaces.js";
import { z } from "zod";

const buildQueryOrderKeys = getEnumKeys(BuildQueryOrder) as [string, ...string[]];
const definitionQueryOrderKeys = getEnumKeys(DefinitionQueryOrder) as [string, ...string[]];
import { StageUpdateType } from "azure-devops-node-api/interfaces/BuildInterfaces.js";
import { ConfigurationType, RepositoryType } from "azure-devops-node-api/interfaces/PipelinesInterfaces.js";
import { mkdirSync, createWriteStream } from "fs";
import { createExternalContentResponse } from "../shared/content-safety.js";
import { dateInputSchema } from "../shared/tool-schemas.js";
import { join, posix, resolve, win32 } from "path";
import { Readable, Transform } from "stream";
import { pipeline } from "stream/promises";
import { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { pipelinesWriteShape, RunPipelineArgs, CreatePipelineArgs, RenamePipelineArgs, UpdateBuildStageArgs, PipelinesWriteArgs } from "./pipelines.dto.js";

const errorResult = (text: string): CallToolResult => ({ content: [{ type: "text", text }], isError: true });
const MAX_ARTIFACT_FILE_BYTES = 1024 * 1024 * 1024;
const MAX_ARTIFACT_BASE64_BYTES = 10 * 1024 * 1024;
const TRUSTED_ARTIFACT_HOSTS = ["dev.azure.com"];
const TRUSTED_ARTIFACT_HOST_SUFFIXES = [".dev.azure.com", ".visualstudio.com"];

function isTrustedArtifactUrl(url: URL): boolean {
  const hostname = url.hostname.toLowerCase();
  return url.protocol === "https:" && (TRUSTED_ARTIFACT_HOSTS.includes(hostname) || TRUSTED_ARTIFACT_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix)));
}

function getArtifactResponseStream(response: Response): Readable {
  if (!response.body) throw new Error("Artifact download returned an empty response body.");
  return Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]);
}

function validateArtifactContentLength(response: Response, maxBytes: number, limitDescription: string): void {
  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new Error(`Artifact download exceeds the ${limitDescription} limit.`);
  }
}

async function runPipeline(args: RunPipelineArgs, connectionProvider: () => Promise<WebApi>): Promise<CallToolResult> {
  if (!args.pipelineId) return errorResult("pipelineId is required for run_pipeline");
  if (!args.previewRun && args.yamlOverride) throw new Error("Parameter 'yamlOverride' can only be specified together with parameter 'previewRun'.");

  const connection = await connectionProvider();
  const pipelinesApi = await connection.getPipelinesApi();
  const runRequest = {
    previewRun: args.previewRun,
    resources: { ...args.resources },
    stagesToSkip: args.stagesToSkip,
    templateParameters: args.templateParameters,
    variables: args.variables,
    yamlOverride: args.yamlOverride,
  };
  const pipelineRun = await pipelinesApi.runPipeline(runRequest, args.project, args.pipelineId, args.pipelineVersion);

  if (pipelineRun.id === undefined) throw new Error("Failed to get build ID from pipeline run");

  return { content: [{ type: "text", text: JSON.stringify(pipelineRun, null, 2) }] };
}

async function createPipeline(args: CreatePipelineArgs, connectionProvider: () => Promise<WebApi>): Promise<CallToolResult> {
  if (!args.name) return errorResult("name is required for create_pipeline");
  if (!args.yamlPath) return errorResult("yamlPath is required for create_pipeline");
  if (!args.repositoryType) return errorResult("repositoryType is required for create_pipeline");
  if (!args.repositoryName) return errorResult("repositoryName is required for create_pipeline");

  const connection = await connectionProvider();
  const pipelinesApi = await connection.getPipelinesApi();
  const repositoryTypeEnumValue = safeEnumConvert(RepositoryType, args.repositoryType);
  const repositoryPayload: Record<string, unknown> = { type: args.repositoryType };

  if (repositoryTypeEnumValue === RepositoryType.AzureReposGit) {
    repositoryPayload.id = args.repositoryId;
    repositoryPayload.name = args.repositoryName;
  } else if (repositoryTypeEnumValue === RepositoryType.GitHub) {
    if (!args.repositoryConnectionId) throw new Error("Parameter 'repositoryConnectionId' is required for GitHub repositories.");
    repositoryPayload.connection = { id: args.repositoryConnectionId };
    repositoryPayload.fullname = args.repositoryName;
  } else {
    throw new Error("Unsupported repository type");
  }

  const yamlConfigurationType = getEnumKeys(ConfigurationType).find((k) => ConfigurationType[k as keyof typeof ConfigurationType] === ConfigurationType.Yaml);
  const createParams: Record<string, unknown> = {
    name: args.name,
    folder: args.folder || "\\",
    configuration: { type: yamlConfigurationType, path: args.yamlPath, repository: repositoryPayload, variables: undefined },
  };
  const newPipeline = await pipelinesApi.createPipeline(createParams, args.project);

  return { content: [{ type: "text", text: JSON.stringify(newPipeline, null, 2) }] };
}

async function renamePipeline(args: RenamePipelineArgs, connectionProvider: () => Promise<WebApi>): Promise<CallToolResult> {
  if (!args.pipelineId) return errorResult("pipelineId is required for rename_pipeline");
  if (!args.name) return errorResult("name is required for rename_pipeline");

  const connection = await connectionProvider();
  const buildApi = await connection.getBuildApi();
  const definition = await buildApi.getDefinition(args.project, args.pipelineId);
  const updatedDefinition = await buildApi.updateDefinition({ ...definition, name: args.name }, args.project, args.pipelineId);

  return { content: [{ type: "text", text: JSON.stringify(updatedDefinition, null, 2) }] };
}

async function updateBuildStage(args: UpdateBuildStageArgs, connectionProvider: () => Promise<WebApi>, tokenProvider: () => Promise<string>, userAgentProvider: () => string): Promise<CallToolResult> {
  if (!args.buildId) return errorResult("buildId is required for update_build_stage");
  if (!args.stageName) return errorResult("stageName is required for update_build_stage");
  if (!args.status) return errorResult("status is required for update_build_stage");

  const connection = await connectionProvider();
  const orgUrl = connection.serverUrl;
  const endpoint = `${orgUrl}/${encodeURIComponent(args.project)}/_apis/build/builds/${args.buildId}/stages/${encodeURIComponent(args.stageName)}?api-version=${apiVersion}`;
  const token = await tokenProvider();
  const body = { forceRetryAllJobs: args.forceRetryAllJobs, state: safeEnumConvert(StageUpdateType, args.status) };
  const response = await fetch(endpoint, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", "Authorization": `Bearer ${token}`, "User-Agent": userAgentProvider() },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to update build stage: ${response.status} ${errorText}`);
  }

  const updatedBuild = await response.text();

  return { content: [{ type: "text", text: JSON.stringify(updatedBuild, null, 2) }] };
}

const pipelinesWriteErrorPrefixes: Record<PipelinesWriteArgs["action"], string> = {
  run_pipeline: "Error running pipeline: ",
  create_pipeline: "Error creating pipeline: ",
  rename_pipeline: "Error renaming pipeline: ",
  update_build_stage: "Error updating build stage: ",
};

const PIPELINE_TOOLS = {
  pipelines_build: "pipelines_build",
  pipelines_build_log: "pipelines_build_log",
  pipelines_definition: "pipelines_definition",
  pipelines_run: "pipelines_run",
  pipelines_artifact: "pipelines_artifact",
  pipelines_write: "pipelines_write",
};

function configurePipelineTools(server: McpServer, tokenProvider: () => Promise<string>, connectionProvider: () => Promise<WebApi>, userAgentProvider: () => string) {
  // ─── pipelines_build ────────────────────────────────────────────────────────
  const pipelinesBuildTool = server.tool(
    PIPELINE_TOOLS.pipelines_build,
    "Retrieve build data for a project. Use the action parameter to specify the operation.",
    {
      action: z
        .enum(["list", "get_status", "get_changes"])
        .describe(
          "The action to perform. Options: list (list builds with optional filters), get_status (get status, issues, and report metadata for a build), get_changes (get commits and work items associated with a build)."
        ),
      project: z.string().describe("Project ID or name."),
      buildId: z.coerce.number().min(1).optional().describe("ID of the build. Required for: get_status, get_changes."),
      // list-specific
      definitions: z.array(z.coerce.number().min(1)).optional().describe("Array of build definition IDs to filter builds. Used for: list."),
      queues: z.array(z.coerce.number().min(1)).optional().describe("Array of queue IDs to filter builds. Used for: list."),
      buildNumber: z.string().optional().describe("Build number to filter builds. Used for: list."),
      minTime: dateInputSchema.optional().describe("Minimum finish time to filter builds. Used for: list."),
      maxTime: dateInputSchema.optional().describe("Maximum finish time to filter builds. Used for: list."),
      requestedFor: z.string().optional().describe("User ID or name who requested the build. Used for: list."),
      reasonFilter: z.number().optional().describe("Reason filter (see BuildReason enum). Used for: list."),
      statusFilter: z.number().optional().describe("Status filter (see BuildStatus enum). Used for: list."),
      resultFilter: z.number().optional().describe("Result filter (see BuildResult enum). Used for: list."),
      tagFilters: z.array(z.string()).optional().describe("Array of tags to filter builds. Used for: list."),
      properties: z.array(z.string()).optional().describe("Array of property names to include in results. Used for: list."),
      top: z.number().optional().describe("Maximum number of builds to return. Used for: list, get_changes."),
      continuationToken: z.string().optional().describe("Token for continuing paged results. Used for: list, get_changes."),
      maxBuildsPerDefinition: z.number().optional().describe("Maximum number of builds per definition. Used for: list."),
      deletedFilter: z.number().optional().describe("Filter for deleted builds (see QueryDeletedOption enum). Used for: list."),
      queryOrder: z.enum(buildQueryOrderKeys).optional().describe("Order in which builds are returned. Used for: list."),
      branchName: z.string().optional().describe("Branch name to filter builds. Used for: list."),
      buildIds: z.array(z.coerce.number().min(1)).optional().describe("Array of specific build IDs to retrieve. Used for: list."),
      repositoryId: z.string().optional().describe("Repository ID to filter builds. Used for: list."),
      repositoryType: z.enum(["TfsGit", "GitHub", "BitbucketCloud"]).optional().describe("Repository type to filter builds. Used for: list."),
      // get_changes-specific
      includeSourceChange: z.boolean().optional().describe("Whether to include source changes in results. Used for: get_changes."),
    },
    async ({
      action,
      project,
      buildId,
      definitions,
      queues,
      buildNumber,
      minTime,
      maxTime,
      requestedFor,
      reasonFilter,
      statusFilter,
      resultFilter,
      tagFilters,
      properties,
      top,
      continuationToken,
      maxBuildsPerDefinition,
      deletedFilter,
      queryOrder,
      branchName,
      buildIds,
      repositoryId,
      repositoryType,
      includeSourceChange,
    }) => {
      try {
        const connection = await connectionProvider();
        const buildApi = await connection.getBuildApi();

        if (action === "list") {
          const builds = await buildApi.getBuilds(
            project,
            definitions,
            queues,
            buildNumber,
            minTime,
            maxTime,
            requestedFor,
            reasonFilter,
            statusFilter,
            resultFilter,
            tagFilters,
            properties,
            top,
            continuationToken,
            maxBuildsPerDefinition,
            deletedFilter,
            safeEnumConvert(BuildQueryOrder, queryOrder),
            branchName,
            buildIds,
            repositoryId,
            repositoryType
          );
          return { content: [{ type: "text", text: JSON.stringify(builds, null, 2) }] };
        }

        if (action === "get_status") {
          if (!buildId) return { content: [{ type: "text", text: "buildId is required for get_status" }], isError: true };
          const build = await buildApi.getBuildReport(project, buildId);
          return { content: [{ type: "text", text: JSON.stringify(build, null, 2) }] };
        }

        if (action === "get_changes") {
          if (!buildId) return { content: [{ type: "text", text: "buildId is required for get_changes" }], isError: true };
          const changes = await buildApi.getBuildChanges(project, buildId, continuationToken, top, includeSourceChange);
          return { content: [{ type: "text", text: JSON.stringify(changes, null, 2) }] };
        }

        return { content: [{ type: "text", text: `Unknown action: ${action}` }], isError: true };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
        const msgs: Record<string, string> = {
          list: `Error fetching builds: ${errorMessage}`,
          get_status: `Error fetching build: ${errorMessage}`,
          get_changes: `Error fetching build changes: ${errorMessage}`,
        };
        return { content: [{ type: "text", text: msgs[action] ?? `Error: ${errorMessage}` }], isError: true };
      }
    }
  );
  pipelinesBuildTool.update({ title: "Get builds" });

  // ─── pipelines_build_log ────────────────────────────────────────────────────
  const pipelinesBuildLogTool = server.tool(
    PIPELINE_TOOLS.pipelines_build_log,
    "Retrieve build log data for a project. Use the action parameter to specify the operation.",
    {
      action: z.enum(["list", "get_content"]).describe("The action to perform. Options: list (list available logs for a build), get_content (get the text content of a specific log by ID)."),
      project: z.string().describe("Project ID or name."),
      buildId: z.coerce.number().min(1).describe("ID of the build. Required for all actions."),
      logId: z.coerce.number().min(1).optional().describe("ID of the log to retrieve. Required for: get_content."),
      startLine: z.coerce.number().optional().describe("Starting line number for the log content, defaults to 0. Used for: get_content."),
      endLine: z.coerce.number().optional().describe("Ending line number for the log content, defaults to end of log. Used for: get_content."),
    },
    async ({ action, project, buildId, logId, startLine, endLine }) => {
      try {
        const connection = await connectionProvider();
        const buildApi = await connection.getBuildApi();

        if (action === "list") {
          const logs = await buildApi.getBuildLogs(project, buildId);
          return { content: [{ type: "text", text: JSON.stringify(logs, null, 2) }] };
        }

        if (action === "get_content") {
          if (!logId) return { content: [{ type: "text", text: "logId is required for get_content" }], isError: true };
          const logLines = await buildApi.getBuildLogLines(project, buildId, logId, startLine, endLine);
          return createExternalContentResponse(logLines, "build log");
        }

        return { content: [{ type: "text", text: `Unknown action: ${action}` }], isError: true };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
        const msgs: Record<string, string> = {
          list: `Error fetching build log: ${errorMessage}`,
          get_content: `Error fetching build log: ${errorMessage}`,
        };
        return { content: [{ type: "text", text: msgs[action] ?? `Error: ${errorMessage}` }], isError: true };
      }
    }
  );
  pipelinesBuildLogTool.update({ title: "Get build logs" });

  // ─── pipelines_definition ───────────────────────────────────────────────────
  const pipelinesDefinitionTool = server.tool(
    PIPELINE_TOOLS.pipelines_definition,
    "Retrieve pipeline definition data for a project. Use the action parameter to specify the operation.",
    {
      action: z
        .enum(["list", "list_revisions"])
        .describe("The action to perform. Options: list (list pipeline definitions with optional filters), list_revisions (list revision history for a pipeline definition)."),
      project: z.string().describe("Project ID or name."),
      definitionId: z.coerce.number().min(1).optional().describe("ID of the build definition. Required for: list_revisions."),
      // list-specific
      repositoryId: z.string().optional().describe("Repository ID to filter definitions. Can be a GUID or name (auto-resolved for TfsGit). Used for: list."),
      repositoryType: z.enum(["TfsGit", "GitHub", "BitbucketCloud"]).optional().describe("Repository type to filter definitions. Used for: list."),
      name: z.string().optional().describe("Name filter for build definitions. Used for: list."),
      path: z.string().optional().describe("Path filter for build definitions. Used for: list."),
      queryOrder: z.enum(definitionQueryOrderKeys).optional().describe("Order in which definitions are returned. Used for: list."),
      top: z.number().optional().describe("Maximum number of definitions to return. Used for: list."),
      continuationToken: z.string().optional().describe("Token for continuing paged results. Used for: list."),
      minMetricsTime: dateInputSchema.optional().describe("Minimum metrics time to filter definitions. Used for: list."),
      definitionIds: z.array(z.coerce.number().min(1)).optional().describe("Array of definition IDs to filter. Used for: list."),
      builtAfter: dateInputSchema.optional().describe("Return definitions that have builds after this date. Used for: list."),
      notBuiltAfter: dateInputSchema.optional().describe("Return definitions without builds after this date. Used for: list."),
      includeAllProperties: z.boolean().optional().describe("Whether to include all properties in results. Used for: list."),
      includeLatestBuilds: z.boolean().optional().describe("Whether to include the latest builds for each definition. Used for: list."),
      taskIdFilter: z.string().optional().describe("Task ID to filter build definitions. Used for: list."),
      processType: z.number().optional().describe("Process type to filter build definitions. Used for: list."),
      yamlFilename: z.string().optional().describe("YAML filename to filter build definitions. Used for: list."),
    },
    async ({
      action,
      project,
      definitionId,
      repositoryId,
      repositoryType,
      name,
      path,
      queryOrder,
      top,
      continuationToken,
      minMetricsTime,
      definitionIds,
      builtAfter,
      notBuiltAfter,
      includeAllProperties,
      includeLatestBuilds,
      taskIdFilter,
      processType,
      yamlFilename,
    }) => {
      try {
        const connection = await connectionProvider();
        const buildApi = await connection.getBuildApi();

        if (action === "list") {
          let resolvedRepositoryId = repositoryId;

          if (repositoryId) {
            const isGuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(repositoryId);

            if (!isGuid && (!repositoryType || repositoryType === "TfsGit")) {
              const gitApi = await connection.getGitApi();
              const repositories = await gitApi.getRepositories(project);
              const repo = repositories?.find((r) => r.name === repositoryId);

              if (!repo?.id) {
                return { content: [{ type: "text", text: `Error: Repository '${repositoryId}' not found in project '${project}'.` }], isError: true };
              }

              resolvedRepositoryId = repo.id;
            }
          }
          const defs = await buildApi.getDefinitions(
            project,
            name,
            resolvedRepositoryId,
            repositoryType,
            safeEnumConvert(DefinitionQueryOrder, queryOrder),
            top,
            continuationToken,
            minMetricsTime,
            definitionIds,
            path,
            builtAfter,
            notBuiltAfter,
            includeAllProperties,
            includeLatestBuilds,
            taskIdFilter,
            processType,
            yamlFilename
          );
          return { content: [{ type: "text", text: JSON.stringify(defs, null, 2) }] };
        }

        if (action === "list_revisions") {
          if (!definitionId) return { content: [{ type: "text", text: "definitionId is required for list_revisions" }], isError: true };
          const revisions = await buildApi.getDefinitionRevisions(project, definitionId);
          return { content: [{ type: "text", text: JSON.stringify(revisions, null, 2) }] };
        }

        return { content: [{ type: "text", text: `Unknown action: ${action}` }], isError: true };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
        const msgs: Record<string, string> = {
          list: `Error fetching build definitions: ${errorMessage}`,
          list_revisions: `Error fetching build definition revisions: ${errorMessage}`,
        };
        return { content: [{ type: "text", text: msgs[action] ?? `Error: ${errorMessage}` }], isError: true };
      }
    }
  );
  pipelinesDefinitionTool.update({ title: "List pipeline definitions and revisions" });

  // ─── pipelines_run ──────────────────────────────────────────────────────────
  const pipelinesRunTool = server.tool(
    PIPELINE_TOOLS.pipelines_run,
    "Retrieve pipeline run data for a project. Use the action parameter to specify the operation.",
    {
      action: z.enum(["get", "list"]).describe("The action to perform. Options: get (get a single pipeline run), list (list runs for a pipeline)."),
      project: z.string().describe("Project ID or name."),
      pipelineId: z.coerce.number().min(1).describe("ID of the pipeline. Required for all actions."),
      runId: z.coerce.number().min(1).optional().describe("ID of the run. Required for: get."),
    },
    async ({ action, project, pipelineId, runId }) => {
      try {
        const connection = await connectionProvider();
        const pipelinesApi = await connection.getPipelinesApi();

        if (action === "get") {
          if (!runId) return { content: [{ type: "text", text: "runId is required for get" }], isError: true };
          const run = await pipelinesApi.getRun(project, pipelineId, runId);
          return { content: [{ type: "text", text: JSON.stringify(run, null, 2) }] };
        }

        if (action === "list") {
          const runs = await pipelinesApi.listRuns(project, pipelineId);
          return { content: [{ type: "text", text: JSON.stringify(runs, null, 2) }] };
        }

        return { content: [{ type: "text", text: `Unknown action: ${action}` }], isError: true };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
        const msgs: Record<string, string> = {
          get: `Error fetching pipeline run: ${errorMessage}`,
          list: `Error fetching pipeline runs: ${errorMessage}`,
        };
        return { content: [{ type: "text", text: msgs[action] ?? `Error: ${errorMessage}` }], isError: true };
      }
    }
  );
  pipelinesRunTool.update({ title: "Get pipeline runs" });

  const pipelinesArtifactTool = server.tool(
    PIPELINE_TOOLS.pipelines_artifact,
    "Retrieve and download build artifacts. Use the action parameter to specify the operation.",
    {
      action: z.enum(["list", "download"]).describe("The action to perform. Options: list (list artifacts for a build), download (download a named build artifact)."),
      project: z.string().describe("Project ID or name."),
      buildId: z.coerce.number().min(1).describe("ID of the build. Required for all actions."),
      artifactName: z.string().optional().describe("Name of the artifact. Required for: download."),
      destinationPath: z.string().optional().describe("Relative local path to download the artifact to. If not provided, returns base64 content. Used for: download."),
    },
    async ({ action, project, buildId, artifactName, destinationPath }) => {
      try {
        // Validate artifact/path inputs before making any network calls
        if (action === "download") {
          if (!artifactName) return { content: [{ type: "text", text: "artifactName is required for download" }], isError: true };

          const hasUnsafePathSegment = (value: string) => value.split(/[\\/]+/).some((segment) => segment === "." || segment === "..");
          const hasPathSeparators = (value: string) => /[\\/]/.test(value);
          const hasDriveLetter = (value: string) => /^[a-zA-Z]:/.test(value);
          const isAbsolutePath = (value: string) => posix.isAbsolute(value) || win32.isAbsolute(value);

          if (hasUnsafePathSegment(artifactName) || hasPathSeparators(artifactName) || hasDriveLetter(artifactName) || isAbsolutePath(artifactName)) {
            throw new Error("Invalid artifactName: artifactName must be a file name, not a path.");
          }
          if (destinationPath && (hasUnsafePathSegment(destinationPath) || isAbsolutePath(destinationPath) || hasDriveLetter(destinationPath))) {
            throw new Error("Invalid destinationPath: use a relative path without path traversal.");
          }
        }

        const connection = await connectionProvider();
        const buildApi = await connection.getBuildApi();

        if (action === "list") {
          const artifacts = await buildApi.getArtifacts(project, buildId);
          return { content: [{ type: "text", text: JSON.stringify(artifacts, null, 2) }] };
        }

        if (action === "download") {
          const resolvedArtifactName = artifactName as string; // validated in pre-flight check above
          const artifact = await buildApi.getArtifact(project, buildId, resolvedArtifactName);

          if (!artifact) {
            return { content: [{ type: "text", text: `Artifact ${resolvedArtifactName} not found in build ${buildId}.` }], isError: true };
          }

          if (!artifact.resource?.downloadUrl) {
            throw new Error(`Artifact ${resolvedArtifactName} does not have a download URL.`);
          }

          const downloadUrl = new URL(artifact.resource.downloadUrl);
          if (!isTrustedArtifactUrl(downloadUrl)) {
            throw new Error(`Untrusted artifact download URL '${downloadUrl.origin}'.`);
          }

          const accessToken = await tokenProvider();
          const response = await fetch(artifact.resource.downloadUrl, {
            headers: { "Authorization": `Bearer ${accessToken}`, "User-Agent": userAgentProvider() },
          });
          if (!response.ok) {
            throw new Error(`Artifact download failed: ${response.status} ${response.statusText}`);
          }

          if (destinationPath) {
            validateArtifactContentLength(response, MAX_ARTIFACT_FILE_BYTES, "1 GB file size");
            const fullDestinationPath = resolve(destinationPath);
            mkdirSync(fullDestinationPath, { recursive: true });
            const fileDestinationPath = join(fullDestinationPath, `${resolvedArtifactName}.zip`);
            const writeStream = createWriteStream(fileDestinationPath);
            let downloadedBytes = 0;
            const sizeLimitStream = new Transform({
              transform(chunk, _encoding, callback) {
                downloadedBytes += chunk.length;
                if (downloadedBytes > MAX_ARTIFACT_FILE_BYTES) {
                  callback(new Error("Artifact download exceeds the 1 GB file size limit."));
                  return;
                }
                callback(null, chunk);
              },
            });

            await pipeline(getArtifactResponseStream(response), sizeLimitStream, writeStream);

            return { content: [{ type: "text", text: `Artifact ${resolvedArtifactName} downloaded to ${destinationPath}.` }] };
          }

          validateArtifactContentLength(response, MAX_ARTIFACT_BASE64_BYTES, "10 MB base64 response size");
          const chunks: Buffer[] = [];
          let downloadedBytes = 0;
          for await (const chunk of getArtifactResponseStream(response)) {
            const bufferChunk = Buffer.from(chunk);
            downloadedBytes += bufferChunk.length;
            if (downloadedBytes > MAX_ARTIFACT_BASE64_BYTES) {
              throw new Error("Artifact download exceeds the 10 MB base64 response size limit.");
            }
            chunks.push(bufferChunk);
          }
          const buffer = Buffer.concat(chunks);
          const base64Data = buffer.toString("base64");

          return {
            content: [{ type: "resource", resource: { uri: `data:application/zip;base64,${base64Data}`, mimeType: "application/zip", text: base64Data } }],
          };
        }

        return { content: [{ type: "text", text: `Unknown action: ${action}` }], isError: true };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
        const msgs: Record<string, string> = {
          list: `Error fetching artifacts: ${errorMessage}`,
          download: `Error downloading artifact: ${errorMessage}`,
        };
        return { content: [{ type: "text", text: msgs[action] ?? `Error: ${errorMessage}` }], isError: true };
      }
    }
  );
  pipelinesArtifactTool.update({ title: "List and download build artifacts" });

  // ─── pipelines_write ────────────────────────────────────────────────────────
  const pipelinesWriteTool = server.tool(
    PIPELINE_TOOLS.pipelines_write,
    "Write operations for pipelines and builds. Use the action parameter to specify the operation.",
    pipelinesWriteShape,
    async (args) => {
      try {
        switch (args.action) {
          case "run_pipeline":
            return await runPipeline(args, connectionProvider);
          case "create_pipeline":
            return await createPipeline(args, connectionProvider);
          case "rename_pipeline":
            return await renamePipeline(args, connectionProvider);
          case "update_build_stage":
            return await updateBuildStage(args, connectionProvider, tokenProvider, userAgentProvider);
          default: {
            const unsupportedAction: never = args.action;
            return errorResult(`Unknown action: ${unsupportedAction}. Supported actions: ${Object.keys(pipelinesWriteErrorPrefixes).sort().join(", ")}`);
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : "Unknown error occurred";
        return errorResult(`${pipelinesWriteErrorPrefixes[args.action]}${message}`);
      }
    }
  );
  pipelinesWriteTool.update({ title: "Manage pipelines and builds" });
}

export { PIPELINE_TOOLS, configurePipelineTools, runPipeline, createPipeline, renamePipeline, updateBuildStage };
export type { RunPipelineArgs, CreatePipelineArgs, RenamePipelineArgs, UpdateBuildStageArgs };
