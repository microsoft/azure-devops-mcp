// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebApi } from "azure-devops-node-api";
import {
  GitRef,
  GitForkRef,
  PullRequestStatus,
  GitVersionType,
  GitHistoryMode,
  GitVersionDescriptor,
  GitPullRequestQuery,
  GitPullRequestQueryInput,
  GitPullRequestQueryType,
  CommentThreadContext,
  CommentThreadStatus,
  GitPullRequestCompletionOptions,
  GitPullRequestMergeStrategy,
  GitPullRequest,
  GitPullRequestCommentThread,
  IdentityRefWithVote,
  Comment,
  ItemContentType,
  VersionControlChangeType,
  VersionControlRecursionType,
} from "azure-devops-node-api/interfaces/GitInterfaces.js";
import { z } from "zod";
import { getCurrentUserDetails, getUserIdFromEmail } from "./auth.js";
import { GitRepository } from "azure-devops-node-api/interfaces/TfvcInterfaces.js";
import { WebApiTagDefinition } from "azure-devops-node-api/interfaces/CoreInterfaces.js";
import { PolicyEvaluationStatus } from "azure-devops-node-api/interfaces/PolicyInterfaces.js";
import { extractAdoStreamError, getEnumKeys, streamToString, apiVersion } from "../utils.js";
import { orgName } from "../index.js";
import { createExternalContentResponse } from "../shared/content-safety.js";

const REPO_TOOLS = {
  repo_repository: "repo_repository",
  repo_pull_request: "repo_pull_request",
  repo_pull_request_org: "repo_pull_request_org",
  repo_pull_request_thread: "repo_pull_request_thread",
  repo_branch: "repo_branch",
  repo_file: "repo_file",
  repo_file_write: "repo_file_write",
  repo_search_commits: "repo_search_commits",
  repo_pull_request_write: "repo_pull_request_write",
  repo_pull_request_thread_write: "repo_pull_request_thread_write",
  repo_create_branch: "repo_create_branch",
};

function branchesFilterOutIrrelevantProperties(branches: GitRef[], top: number) {
  return branches
    ?.flatMap((branch) => (branch.name ? [branch.name] : []))
    ?.filter((branch) => branch.startsWith("refs/heads/"))
    .map((branch) => branch.replace("refs/heads/", ""))
    .sort((a, b) => b.localeCompare(a))
    .slice(0, top);
}

function trimPullRequestThread(thread: GitPullRequestCommentThread) {
  return {
    id: thread.id,
    publishedDate: thread.publishedDate,
    lastUpdatedDate: thread.lastUpdatedDate,
    status: thread.status,
    comments: trimComments(thread.comments),
    threadContext: thread.threadContext,
    pullRequestThreadContext: thread.pullRequestThreadContext,
  };
}

function trimComment(comment: Comment) {
  return {
    id: comment.id,
    author: {
      displayName: comment.author?.displayName,
      uniqueName: comment.author?.uniqueName,
    },
    content: comment.content,
    publishedDate: comment.publishedDate,
    lastUpdatedDate: comment.lastUpdatedDate,
    lastContentUpdatedDate: comment.lastContentUpdatedDate,
    ...(comment.parentCommentId !== undefined ? { parentCommentId: comment.parentCommentId } : {}),
  };
}

function trimComments(comments: Comment[] | undefined | null) {
  return comments?.filter((comment) => !comment.isDeleted)?.map(trimComment);
}

function pullRequestStatusStringToInt(status: string): number {
  switch (status) {
    case "Abandoned":
      return PullRequestStatus.Abandoned.valueOf();
    case "Active":
      return PullRequestStatus.Active.valueOf();
    case "All":
      return PullRequestStatus.All.valueOf();
    case "Completed":
      return PullRequestStatus.Completed.valueOf();
    case "NotSet":
      return PullRequestStatus.NotSet.valueOf();
    default:
      throw new Error(`Unknown pull request status: ${status}`);
  }
}

function filterReposByName(repositories: GitRepository[], repoNameFilter: string): GitRepository[] {
  const lowerCaseFilter = repoNameFilter.toLowerCase();
  return repositories?.filter((repo) => repo.name?.toLowerCase().includes(lowerCaseFilter));
}

function trimPullRequest(pr: GitPullRequest | null | undefined, includeDescription = false) {
  if (!pr) {
    return null;
  }
  const statusName = typeof pr.status === "number" ? (PullRequestStatus[pr.status] ?? "Unknown") : "Unknown";
  return {
    pullRequestId: pr.pullRequestId,
    codeReviewId: pr.codeReviewId,
    repository: pr.repository?.name,
    status: pr.status,
    statusName,
    createdBy: {
      displayName: pr.createdBy?.displayName,
      uniqueName: pr.createdBy?.uniqueName,
    },
    creationDate: pr.creationDate,
    closedDate: pr.closedDate,
    title: pr.title,
    ...(includeDescription ? { description: pr.description ?? "" } : {}),
    isDraft: pr.isDraft,
    sourceRefName: pr.sourceRefName,
    targetRefName: pr.targetRefName,
    project: pr.repository?.project?.name,
  };
}

function trimOrganizationPullRequest(pr: GitPullRequest) {
  return {
    ...trimPullRequest(pr),
    projectId: pr.repository?.project?.id,
    repositoryId: pr.repository?.id,
    createdBy: {
      id: pr.createdBy?.id,
      displayName: pr.createdBy?.displayName,
      uniqueName: pr.createdBy?.uniqueName,
    },
    reviewers: pr.reviewers?.map((reviewer) => ({
      id: reviewer.id,
      displayName: reviewer.displayName,
      uniqueName: reviewer.uniqueName,
      vote: reviewer.vote,
      isRequired: reviewer.isRequired,
    })),
    webUrl: pr.remoteUrl,
  };
}

async function getOrganizationPullRequests(connection: WebApi, identityFilter: "creatorId" | "reviewerId", identityId: string, status: number, skip: number, top: number): Promise<GitPullRequest[]> {
  const url = new URL(`${connection.serverUrl.replace(/\/$/, "")}/_apis/git/pullrequests`);

  url.searchParams.set("api-version", "7.1");
  url.searchParams.set("$skip", String(skip));
  url.searchParams.set("$top", String(top));
  url.searchParams.set(`searchCriteria.${identityFilter}`, identityId);
  url.searchParams.set("searchCriteria.status", String(status));

  const response = await connection.rest.get<{ value?: GitPullRequest[] }>(url.toString(), { deserializeDates: true });
  return response.result?.value ?? [];
}

function buildVersionDescriptor(version?: string, versionType?: string): GitVersionDescriptor | undefined {
  if (!version) return undefined;
  const versionTypeMap: Record<string, GitVersionType> = {
    Branch: GitVersionType.Branch,
    Commit: GitVersionType.Commit,
    Tag: GitVersionType.Tag,
  };
  return {
    version,
    versionType: versionTypeMap[versionType || "Branch"] ?? GitVersionType.Branch,
  };
}

function configureRepoTools(server: McpServer, tokenProvider: () => Promise<string>, connectionProvider: () => Promise<WebApi>, userAgentProvider: () => string) {
  // --- repo_repository -------------------------------------------------------
  const repoRepositoryTool = server.tool(
    REPO_TOOLS.repo_repository,
    "Retrieve repository data for an organization or project. Use the action parameter to specify the operation.",
    {
      action: z.enum(["get", "list"]).describe("The action to perform. Options: get (get a repository by name or ID), list (list repositories in a project)."),
      project: z.string().optional().describe("The name or ID of the Azure DevOps project. Required for get and list."),
      repositoryNameOrId: z.string().optional().describe("Repository name or ID. Required for get."),
      top: z.coerce.number().default(100).describe("The maximum number of repositories to return. Used for list. Defaults to 100."),
      skip: z.coerce.number().default(0).describe("The number of repositories to skip. Used for list. Defaults to 0."),
      repoNameFilter: z.string().optional().describe("Optional filter to search for repositories by name. Used for list."),
    },
    async ({ action, project, repositoryNameOrId, top, skip, repoNameFilter }) => {
      try {
        const connection = await connectionProvider();
        const gitApi = await connection.getGitApi();

        if (action === "get") {
          if (!project) return { content: [{ type: "text", text: "project is required for get" }], isError: true };
          if (!repositoryNameOrId) return { content: [{ type: "text", text: "repositoryNameOrId is required for get" }], isError: true };

          const repositories = await gitApi.getRepositories(project);
          const repository = repositories?.find((repo) => repo.name === repositoryNameOrId || repo.id === repositoryNameOrId);

          if (!repository) {
            return { content: [{ type: "text", text: `Repository ${repositoryNameOrId} not found in project ${project}` }], isError: true };
          }
          return { content: [{ type: "text", text: JSON.stringify(repository, null, 2) }] };
        }

        if (action === "list") {
          if (!project) return { content: [{ type: "text", text: "project is required for list" }], isError: true };

          const repositories = await gitApi.getRepositories(project, false, false, false);
          const filteredRepositories = repoNameFilter ? filterReposByName(repositories, repoNameFilter) : repositories;
          const paginatedRepositories = filteredRepositories?.sort((a, b) => a.name?.localeCompare(b.name ?? "") ?? 0).slice(skip, skip + top);

          const trimmedRepositories = paginatedRepositories?.map((repo) => ({
            id: repo.id,
            name: repo.name,
            isDisabled: repo.isDisabled,
            isFork: repo.isFork,
            isInMaintenance: repo.isInMaintenance,
            webUrl: repo.webUrl,
            size: repo.size,
          }));

          return { content: [{ type: "text", text: JSON.stringify(trimmedRepositories, null, 2) }] };
        }

        return { content: [{ type: "text", text: `Unknown action: ${action}` }], isError: true };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
        return { content: [{ type: "text", text: `Error with repository operation: ${errorMessage}` }], isError: true };
      }
    }
  );
  repoRepositoryTool.update({ title: "Get repositories" });

  // --- repo_pull_request -----------------------------------------------------
  const repoPullRequestTool = server.tool(
    REPO_TOOLS.repo_pull_request,
    "Retrieve pull request data for a specific repository or project, or retrieve one pull request by ID. For the authenticated user's active pull requests across the entire organization, use repo_pull_request_org.",
    {
      action: z
        .enum(["get", "list", "list_by_commits", "list_policy_evaluations"])
        .describe(
          "The action to perform. Options: get (get a pull request by ID), list (list pull requests in a repository or project), list_by_commits (find pull requests that contain specific commit IDs), list_policy_evaluations (list branch policy evaluations for a pull request)."
        ),
      repositoryId: z.string().optional().describe("The ID or name of the repository. Required for get. Optional for list. When using a name instead of a GUID, project must also be provided."),
      pullRequestId: z.coerce.number().min(1).optional().describe("The ID of the pull request. Required for get and list_policy_evaluations."),
      project: z.string().optional().describe("Project ID or name. Required for list_by_commits and when repositoryId is a name. Optional when repositoryId is a GUID."),
      includeWorkItemRefs: z.boolean().optional().default(false).describe("Whether to include work item references. Used for get."),
      includeLabels: z.boolean().optional().default(false).describe("Whether to include labels. Used for get."),
      includeChangedFiles: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          "Whether to include the list of changed files, compared against the common commit (iteration 0). When changedFilesSummary returns a nextSkip greater than 0, pass nextSkip and nextTop back as skip and top for the next page. Used for get."
        ),
      iterationId: z.coerce.number().int().min(1).optional().describe("Pull request iteration ID for get with includeChangedFiles. Defaults to the latest iteration."),
      top: z.coerce.number().default(100).describe("The maximum number of pull requests to return (list), or of changed files to return (get with includeChangedFiles). Defaults to 100."),
      skip: z.coerce.number().default(0).describe("The number of pull requests to skip (list), or of changed files to skip (get with includeChangedFiles). Defaults to 0."),
      created_by_me: z.boolean().default(false).describe("Filter pull requests created by the current user. Used for list."),
      created_by_user: z.string().optional().describe("Filter pull requests created by a specific user email. Used for list."),
      i_am_reviewer: z.boolean().default(false).describe("Filter pull requests where the current user is a reviewer. Used for list."),
      user_is_reviewer: z.string().optional().describe("Filter pull requests where a specific user is a reviewer (email). Used for list."),
      status: z
        .enum(getEnumKeys(PullRequestStatus) as [string, ...string[]])
        .default("Active")
        .describe("Filter pull requests by status. Used for list. Defaults to 'Active'."),
      sourceRefName: z.string().optional().describe("Filter by source branch. Used for list."),
      targetRefName: z.string().optional().describe("Filter by target branch. Used for list and create."),
      repository: z.string().optional().describe("Repository name or ID. Required for list_by_commits."),
      commits: z.array(z.string()).optional().describe("Array of commit IDs to query. Required for list_by_commits."),
      queryType: z
        .enum(Object.values(GitPullRequestQueryType).filter((v): v is string => typeof v === "string") as [string, ...string[]])
        .optional()
        .default(GitPullRequestQueryType[GitPullRequestQueryType.LastMergeCommit])
        .describe("Type of commit query. Used for list_by_commits."),
      includeNotApplicable: z.boolean().optional().default(false).describe("Whether to include policy evaluations that do not apply. Used for list_policy_evaluations."),
      policyTop: z.coerce.number().optional().describe("Maximum number of policy evaluations to return."),
      policySkip: z.coerce.number().optional().describe("Number of policy evaluations to skip."),
    },
    async ({
      action,
      repositoryId,
      pullRequestId,
      project,
      includeWorkItemRefs,
      includeLabels,
      includeChangedFiles,
      iterationId,
      top,
      skip,
      created_by_me,
      created_by_user,
      i_am_reviewer,
      user_is_reviewer,
      status,
      sourceRefName,
      targetRefName,
      repository,
      commits,
      queryType,
      includeNotApplicable,
      policyTop,
      policySkip,
    }) => {
      try {
        if (action === "list_policy_evaluations") {
          if (!project) return { content: [{ type: "text", text: "project is required for list_policy_evaluations" }], isError: true };
          if (!pullRequestId) return { content: [{ type: "text", text: "pullRequestId is required for list_policy_evaluations" }], isError: true };

          const connection = await connectionProvider();
          const gitApi = await connection.getGitApi();
          const pullRequest = await gitApi.getPullRequestById(pullRequestId, project);
          const projectId = pullRequest.repository?.project?.id;
          if (!projectId) return { content: [{ type: "text", text: `Could not determine project ID for pull request ${pullRequestId}.` }], isError: true };

          const policyApi = await connection.getPolicyApi();
          const evaluations = await policyApi.getPolicyEvaluations(project, `vstfs:///CodeReview/CodeReviewId/${projectId}/${pullRequestId}`, includeNotApplicable, policyTop, policySkip);

          const result = evaluations.map((evaluation) => ({
            evaluationId: evaluation.evaluationId,
            status: typeof evaluation.status === "number" ? (PolicyEvaluationStatus[evaluation.status] ?? "Unknown") : "Unknown",
            configuration: evaluation.configuration
              ? {
                  id: evaluation.configuration.id,
                  isBlocking: evaluation.configuration.isBlocking,
                  isEnabled: evaluation.configuration.isEnabled,
                  type: evaluation.configuration.type?.displayName,
                }
              : undefined,
            context: evaluation.context,
          }));

          return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
        }

        if (action === "get") {
          if (!repositoryId) return { content: [{ type: "text", text: "repositoryId is required for get" }], isError: true };
          if (!pullRequestId) return { content: [{ type: "text", text: "pullRequestId is required for get" }], isError: true };
          if (iterationId !== undefined && !includeChangedFiles) return { content: [{ type: "text", text: "includeChangedFiles is required when iterationId is provided" }], isError: true };
          if (!project && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(repositoryId)) {
            return {
              content: [{ type: "text", text: "When repositoryId is a repository name, project is required. Provide the project name or ID, or use the repository GUID." }],
              isError: true,
            };
          }

          const connection = await connectionProvider();
          const gitApi = await connection.getGitApi();
          const pullRequest = await gitApi.getPullRequest(repositoryId, pullRequestId, project, undefined, undefined, undefined, undefined, includeWorkItemRefs);
          let enhancedResponse: Record<string, unknown> = { ...pullRequest };

          if (includeLabels) {
            try {
              const projectId = pullRequest.repository?.project?.id;
              const projectName = pullRequest.repository?.project?.name;
              const labels = await gitApi.getPullRequestLabels(repositoryId, pullRequestId, projectName, projectId);
              const labelNames = labels.map((label) => label.name).filter((name) => name !== undefined);
              enhancedResponse = { ...enhancedResponse, labelSummary: { labels: labelNames, labelCount: labelNames.length } };
            } catch (error) {
              console.warn(`Error fetching PR labels: ${error instanceof Error ? error.message : "Unknown error"}`);
              enhancedResponse = { ...enhancedResponse, labelSummary: {} };
            }
          }

          if (includeChangedFiles) {
            try {
              const iterations = iterationId === undefined ? await gitApi.getPullRequestIterations(repositoryId, pullRequestId, project) : undefined;
              const selectedIteration = iterationId === undefined ? iterations?.[iterations.length - 1] : await gitApi.getPullRequestIteration(repositoryId, pullRequestId, iterationId, project);
              if (iterationId !== undefined && selectedIteration?.id !== iterationId) throw new Error(`Pull request iteration ${iterationId} not found.`);
              if (selectedIteration?.id != null) {
                const changes = await gitApi.getPullRequestIterationChanges(repositoryId, pullRequestId, selectedIteration.id, project, top, skip);
                enhancedResponse = {
                  ...enhancedResponse,
                  changedFilesSummary: {
                    changeEntries: changes?.changeEntries ?? [],
                    fileCount: changes?.changeEntries?.length ?? 0,
                    firstComparingIteration: 0,
                    secondComparingIteration: selectedIteration.id,
                    sourceRefCommitId: selectedIteration.sourceRefCommit?.commitId,
                    targetRefCommitId: selectedIteration.targetRefCommit?.commitId,
                    commonRefCommitId: selectedIteration.commonRefCommit?.commitId,
                    nextSkip: changes?.nextSkip,
                    nextTop: changes?.nextTop,
                  },
                };
              } else {
                enhancedResponse = { ...enhancedResponse, changedFilesSummary: { changeEntries: [], fileCount: 0 } };
              }
            } catch (error) {
              if (iterationId !== undefined) throw error;
              console.warn(`Error fetching PR changed files: ${error instanceof Error ? error.message : "Unknown error"}`);
              enhancedResponse = { ...enhancedResponse, changedFilesSummary: {} };
            }
          }

          return createExternalContentResponse(enhancedResponse, "pull request");
        }

        const connection = await connectionProvider();
        const gitApi = await connection.getGitApi();

        if (action === "list") {
          if (!repositoryId && !project) {
            return { content: [{ type: "text", text: "Either repositoryId or project must be provided." }], isError: true };
          }

          const searchCriteria: {
            status: number;
            repositoryId?: string;
            creatorId?: string;
            reviewerId?: string;
            sourceRefName?: string;
            targetRefName?: string;
          } = { status: pullRequestStatusStringToInt(status) };

          if (repositoryId) searchCriteria.repositoryId = repositoryId;
          if (sourceRefName) searchCriteria.sourceRefName = sourceRefName;
          if (targetRefName) searchCriteria.targetRefName = targetRefName;

          if (created_by_user) {
            try {
              const userId = await getUserIdFromEmail(created_by_user, tokenProvider, connectionProvider, userAgentProvider);
              searchCriteria.creatorId = userId;
            } catch (error) {
              return { content: [{ type: "text", text: `Error finding user with email ${created_by_user}: ${error instanceof Error ? error.message : String(error)}` }], isError: true };
            }
          } else if (created_by_me) {
            const data = await getCurrentUserDetails(tokenProvider, connectionProvider, userAgentProvider);
            searchCriteria.creatorId = data.authenticatedUser.id;
          }

          if (user_is_reviewer) {
            try {
              const reviewerUserId = await getUserIdFromEmail(user_is_reviewer, tokenProvider, connectionProvider, userAgentProvider);
              searchCriteria.reviewerId = reviewerUserId;
            } catch (error) {
              return { content: [{ type: "text", text: `Error finding reviewer with email ${user_is_reviewer}: ${error instanceof Error ? error.message : String(error)}` }], isError: true };
            }
          } else if (i_am_reviewer) {
            const data = await getCurrentUserDetails(tokenProvider, connectionProvider, userAgentProvider);
            searchCriteria.reviewerId = data.authenticatedUser.id;
          }

          let pullRequests;
          /* istanbul ignore else */
          if (repositoryId) {
            pullRequests = await gitApi.getPullRequests(repositoryId, searchCriteria, project, undefined, skip, top);
          } else if (project) {
            pullRequests = await gitApi.getPullRequestsByProject(project, searchCriteria, undefined, skip, top);
          }

          const filteredPullRequests = pullRequests?.map((pr) => trimPullRequest(pr));
          return { content: [{ type: "text", text: JSON.stringify(filteredPullRequests, null, 2) }] };
        }

        if (action === "list_by_commits") {
          if (!project) return { content: [{ type: "text", text: "project is required for list_by_commits" }], isError: true };
          if (!repository) return { content: [{ type: "text", text: "repository is required for list_by_commits" }], isError: true };
          if (!commits || commits.length === 0) return { content: [{ type: "text", text: "commits is required for list_by_commits" }], isError: true };

          const query: GitPullRequestQuery = {
            queries: [
              {
                items: commits,
                type: GitPullRequestQueryType[queryType as keyof typeof GitPullRequestQueryType],
              } as GitPullRequestQueryInput,
            ],
          };

          const queryResult = await gitApi.getPullRequestQuery(query, repository, project);
          return { content: [{ type: "text", text: JSON.stringify(queryResult, null, 2) }] };
        }

        return { content: [{ type: "text", text: `Unknown action: ${action}` }], isError: true };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
        return { content: [{ type: "text", text: `Error with pull request operation: ${errorMessage}` }], isError: true };
      }
    }
  );
  repoPullRequestTool.update({ title: "Get pull requests" });

  // --- repo_pull_request_org -------------------------------------------------
  const repoPullRequestOrgTool = server.tool(
    REPO_TOOLS.repo_pull_request_org,
    "List active pull requests across all projects and repositories in the organization for the authenticated user. Use this tool for organization-wide requests such as 'my pull requests' or 'pull requests awaiting my review'. For a specific project, repository, or pull request ID, use repo_pull_request.",
    {
      is_reviewer: z
        .boolean()
        .default(false)
        .describe("Set to true for active pull requests where the authenticated user is a reviewer. Set to false for active pull requests created by the authenticated user."),
      reviewStatus: z
        .enum(["all", "approved", "pending"])
        .default("all")
        .describe(
          "Filter by the authenticated user's reviewer vote when is_reviewer is true: all includes every vote, approved includes Approved and Approved with suggestions, and pending includes only No vote."
        ),
      top: z.coerce.number().default(100).describe("The maximum number of active pull requests to retrieve before applying the reviewStatus filter. Defaults to 100."),
      skip: z.coerce.number().default(0).describe("The number of active pull requests to skip before applying the reviewStatus filter. Defaults to 0."),
    },
    async ({ is_reviewer, reviewStatus, top, skip }) => {
      try {
        const currentUser = await getCurrentUserDetails(tokenProvider, connectionProvider, userAgentProvider);
        const userId = currentUser.authenticatedUser.id;
        const identityFilter = is_reviewer ? "reviewerId" : "creatorId";
        const connection = await connectionProvider();
        const pullRequests = await getOrganizationPullRequests(connection, identityFilter, userId, PullRequestStatus.Active, skip, top);

        const filteredPullRequests = pullRequests.filter((pullRequest) => {
          if (!is_reviewer || reviewStatus === "all") return true;

          const reviewer = pullRequest.reviewers?.find((item) => item.id === userId);
          if (reviewStatus === "approved") return reviewer?.vote === 10 || reviewer?.vote === 5;
          return reviewer?.vote === 0;
        });

        const trimmedPullRequests = filteredPullRequests.map((pullRequest) => trimOrganizationPullRequest(pullRequest));

        return { content: [{ type: "text", text: JSON.stringify(trimmedPullRequests, null, 2) }] };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
        return { content: [{ type: "text", text: `Error with organization pull request operation: ${errorMessage}` }], isError: true };
      }
    }
  );
  repoPullRequestOrgTool.update({ title: "List my pull requests across the organization" });

  // --- repo_pull_request_thread ----------------------------------------------
  const repoPullRequestThreadTool = server.tool(
    REPO_TOOLS.repo_pull_request_thread,
    "Retrieve pull request thread and comment data. Use the action parameter to specify the operation.",
    {
      action: z.enum(["list", "list_comments"]).describe("The action to perform. Options: list (list comment threads on a pull request), list_comments (list comments in a specific thread)."),
      repositoryId: z.string().describe("The ID or name of the repository. When using a name instead of a GUID, project must also be provided."),
      pullRequestId: z.coerce.number().min(1).describe("The ID of the pull request."),
      project: z.string().optional().describe("Project ID or project name. Required when repositoryId is a name instead of a GUID."),
      threadId: z.coerce.number().min(1).optional().describe("The ID of the thread. Required for list_comments."),
      iteration: z.coerce.number().min(1).optional().describe("The iteration ID. Used for list."),
      baseIteration: z.coerce.number().min(1).optional().describe("The base iteration ID. Used for list."),
      top: z.coerce.number().default(100).describe("The maximum number of results to return. Defaults to 100."),
      skip: z.coerce.number().default(0).describe("The number of results to skip. Defaults to 0."),
      fullResponse: z.boolean().optional().default(false).describe("Return full JSON response instead of trimmed data."),
      status: z
        .enum(getEnumKeys(CommentThreadStatus) as [string, ...string[]])
        .optional()
        .describe("Filter threads by status. Used for list."),
      authorEmail: z.string().optional().describe("Filter threads by the email of the thread author. Used for list."),
      authorDisplayName: z.string().optional().describe("Filter threads by the display name of the thread author. Used for list."),
    },
    async ({ action, repositoryId, pullRequestId, project, threadId, iteration, baseIteration, top, skip, fullResponse, status, authorEmail, authorDisplayName }) => {
      try {
        const connection = await connectionProvider();
        const gitApi = await connection.getGitApi();

        if (action === "list") {
          const threads = (await gitApi.getThreads(repositoryId, pullRequestId, project, iteration, baseIteration)) ?? [];
          let filteredThreads = threads;

          if (status !== undefined) {
            const statusValue = CommentThreadStatus[status as keyof typeof CommentThreadStatus];
            filteredThreads = filteredThreads.filter((thread) => thread.status === statusValue);
          }
          if (authorEmail !== undefined) {
            filteredThreads = filteredThreads.filter((thread) => {
              const firstComment = thread.comments?.[0];
              return firstComment?.author?.uniqueName?.toLowerCase() === authorEmail.toLowerCase();
            });
          }
          if (authorDisplayName !== undefined) {
            const lowerAuthorName = authorDisplayName.toLowerCase();
            filteredThreads = filteredThreads.filter((thread) => {
              const firstComment = thread.comments?.[0];
              return firstComment?.author?.displayName?.toLowerCase().includes(lowerAuthorName);
            });
          }

          const paginatedThreads = filteredThreads.sort((a, b) => (a.id ?? 0) - (b.id ?? 0)).slice(skip, skip + top);

          if (fullResponse) {
            return { content: [{ type: "text", text: JSON.stringify(paginatedThreads, null, 2) }] };
          }

          const trimmedThreads = paginatedThreads.map((thread) => trimPullRequestThread(thread));
          return { content: [{ type: "text", text: JSON.stringify(trimmedThreads, null, 2) }] };
        }

        if (action === "list_comments") {
          if (!threadId) return { content: [{ type: "text", text: "threadId is required for list_comments" }], isError: true };

          const comments = await gitApi.getComments(repositoryId, pullRequestId, threadId, project);
          const paginatedComments = comments?.sort((a, b) => (a.id ?? 0) - (b.id ?? 0)).slice(skip, skip + top);

          if (fullResponse) {
            return { content: [{ type: "text", text: JSON.stringify(paginatedComments, null, 2) }] };
          }

          const trimmedComments = trimComments(paginatedComments);
          return { content: [{ type: "text", text: JSON.stringify(trimmedComments, null, 2) }] };
        }

        return { content: [{ type: "text", text: `Unknown action: ${action}` }], isError: true };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
        return { content: [{ type: "text", text: `Error with pull request thread operation: ${errorMessage}` }], isError: true };
      }
    }
  );
  repoPullRequestThreadTool.update({ title: "Get pull request threads and comments" });

  // --- repo_branch -----------------------------------------------------------
  const repoBranchTool = server.tool(
    REPO_TOOLS.repo_branch,
    "Retrieve branch data for a repository. Use the action parameter to specify the operation.",
    {
      action: z
        .enum(["get", "list", "list_mine"])
        .describe("The action to perform. Options: get (get a branch by name), list (list branches in a repository), list_mine (list branches the current user has pushed to)."),
      repositoryId: z.string().describe("The ID or name of the repository. When using a name instead of a GUID, project must also be provided."),
      project: z.string().optional().describe("Project ID or project name. Required when repositoryId is a name instead of a GUID."),
      branchName: z.string().optional().describe("The name of the branch. Required for get."),
      top: z.coerce.number().default(100).describe("The maximum number of branches to return. Used for list and list_mine. Defaults to 100."),
      filterContains: z.string().optional().describe("Filter branches containing this string. Used for list and list_mine."),
    },
    async ({ action, repositoryId, project, branchName, top, filterContains }) => {
      try {
        const connection = await connectionProvider();
        const gitApi = await connection.getGitApi();

        if (action === "get") {
          if (!branchName) return { content: [{ type: "text", text: "branchName is required for get" }], isError: true };

          const branches = await gitApi.getRefs(repositoryId, project, "heads/", false, false, undefined, false, undefined, branchName);
          const branch = branches.find((branch) => branch.name === `refs/heads/${branchName}` || branch.name === branchName);

          if (!branch) {
            return { content: [{ type: "text", text: `Branch ${branchName} not found in repository ${repositoryId}` }], isError: true };
          }
          return { content: [{ type: "text", text: JSON.stringify(branch, null, 2) }] };
        }

        if (action === "list") {
          const branches = await gitApi.getRefs(repositoryId, project, "heads/", undefined, undefined, undefined, undefined, undefined, filterContains);
          const filteredBranches = branchesFilterOutIrrelevantProperties(branches, top);
          return { content: [{ type: "text", text: JSON.stringify(filteredBranches, null, 2) }] };
        }

        if (action === "list_mine") {
          const branches = await gitApi.getRefs(repositoryId, project, undefined, undefined, undefined, true, undefined, undefined, filterContains);
          const filteredBranches = branchesFilterOutIrrelevantProperties(branches, top);
          return { content: [{ type: "text", text: JSON.stringify(filteredBranches, null, 2) }] };
        }

        return { content: [{ type: "text", text: `Unknown action: ${action}` }], isError: true };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
        return { content: [{ type: "text", text: `Error with branch operation: ${errorMessage}` }], isError: true };
      }
    }
  );
  repoBranchTool.update({ title: "Get repository branches" });

  // --- repo_file -------------------------------------------------------------
  const fileVersionTypeStrings = getEnumKeys(GitVersionType);

  const repoFileTool = server.tool(
    REPO_TOOLS.repo_file,
    "Retrieve file data from a repository. Use the action parameter to specify the operation.",
    {
      action: z
        .enum(["get_content", "list_directory"])
        .describe("The action to perform. Options: get_content (get the text content of a file at a specific branch, tag, or commit), list_directory (list files and folders in a directory)."),
      repositoryId: z.string().describe("The ID or name of the repository."),
      path: z.string().optional().default("/").describe("The file or directory path. Required for get_content. Defaults to '/' for list_directory."),
      project: z.string().optional().describe("Project ID or project name. Required when repositoryId is a name."),
      version: z.string().optional().describe("Version string: branch name, tag name, or commit SHA."),
      versionType: z
        .enum(fileVersionTypeStrings as [string, ...string[]])
        .optional()
        .describe("How to interpret the version parameter. Defaults to 'Commit' for get_content and 'Branch' for list_directory."),
      recursive: z.boolean().optional().default(false).describe("Whether to list items recursively. Used for list_directory. Defaults to false."),
      recursionDepth: z.coerce.number().min(1).optional().default(1).describe("Maximum depth for recursive listing. Used for list_directory when recursive is true. Defaults to 1."),
    },
    async ({ action, repositoryId, path, project, version, versionType, recursive, recursionDepth }) => {
      try {
        const connection = await connectionProvider();
        const gitApi = await connection.getGitApi();

        if (action === "get_content") {
          if (!path) return { content: [{ type: "text", text: "path is required for get_content" }], isError: true };

          const versionDescriptor = buildVersionDescriptor(version, versionType ?? "Commit");

          const stream = await gitApi.getItemText(repositoryId, path, project, undefined, undefined, undefined, undefined, false, versionDescriptor, true);
          const content = await streamToString(stream);

          const streamError = extractAdoStreamError(content);
          if (streamError) {
            return { content: [{ type: "text", text: `Error getting file content for '${path}': ${streamError}` }], isError: true };
          }

          return createExternalContentResponse(content, "repository file");
        }

        if (action === "list_directory") {
          const versionDescriptor = buildVersionDescriptor(version, versionType);
          const clampedDepth = Math.min(Math.max(recursionDepth || 1, 1), 10);
          const recursionType = recursive ? VersionControlRecursionType.Full : VersionControlRecursionType.OneLevel;

          const items = await gitApi.getItems(repositoryId, project, path, recursionType, true, false, false, false, versionDescriptor);

          if (!items || items.length === 0) {
            return { content: [{ type: "text", text: `No items found at path: ${path}. The path may not exist in the repository.` }], isError: true };
          }

          let filteredItems = items;

          if (recursive && clampedDepth < 10) {
            const basePath = path === "/" ? "" : path;
            const baseDepth = basePath.split("/").filter((p) => p).length;
            filteredItems = items.filter((item) => {
              if (!item.path) return false;
              const itemDepth = item.path.split("/").filter((p) => p).length;
              return itemDepth <= baseDepth + clampedDepth;
            });
          }

          const formattedItems = filteredItems.map((item) => ({
            path: item.path,
            isFolder: item.isFolder,
            gitObjectType: item.gitObjectType,
            commitId: item.commitId,
            contentMetadata: item.contentMetadata ? { contentType: item.contentMetadata.contentType, fileName: item.contentMetadata.fileName } : undefined,
          }));

          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({ count: formattedItems.length, path, recursive, recursionDepth: recursive ? clampedDepth : undefined, items: formattedItems }, null, 2),
              },
            ],
          };
        }

        return { content: [{ type: "text", text: `Unknown action: ${action}` }], isError: true };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
        return { content: [{ type: "text", text: `Error with file operation: ${errorMessage}` }], isError: true };
      }
    }
  );
  repoFileTool.update({ title: "Get repository files and directories" });

  // --- repo_file_write -------------------------------------------------------
  const repoFileWriteTool = server.tool(
    REPO_TOOLS.repo_file_write,
    "Create or update a text file in an existing repository branch and commit the change.",
    {
      action: z.enum(["create", "update"]).describe("Whether to create a new file or update an existing file."),
      repositoryId: z.string().describe("The ID or name of the repository."),
      project: z.string().optional().describe("Project ID or project name. Required when repositoryId is a name."),
      branchName: z.string().min(1).describe("The name of the existing branch to update, without the 'refs/heads/' prefix."),
      path: z.string().min(1).describe("The absolute repository path of the file, for example '/src/example.ts'."),
      content: z.string().describe("The complete UTF-8 text content to write to the file."),
      commitMessage: z.string().min(1).describe("The commit message for the file change."),
      expectedOldObjectId: z
        .string()
        .optional()
        .describe("The expected current commit ID of the branch. When provided, the push fails if the branch has moved. If omitted, the current branch head is retrieved before pushing."),
    },
    async ({ action, repositoryId, project, branchName, path, content, commitMessage, expectedOldObjectId }) => {
      try {
        const connection = await connectionProvider();
        const gitApi = await connection.getGitApi();
        const refName = `refs/heads/${branchName}`;
        const refs = await gitApi.getRefs(repositoryId, project, "heads/", false, false, undefined, false, undefined, branchName);
        const branch = refs.find((ref) => ref.name === refName);

        if (!branch?.objectId) {
          return { content: [{ type: "text", text: `Error: Branch '${branchName}' not found in repository ${repositoryId}` }], isError: true };
        }

        if (expectedOldObjectId && expectedOldObjectId !== branch.objectId) {
          return { content: [{ type: "text", text: `Error: Branch '${branchName}' has moved from expected commit ${expectedOldObjectId}` }], isError: true };
        }

        const oldObjectId = branch.objectId;
        const filePath = path.startsWith("/") ? path : `/${path}`;
        const push = await gitApi.createPush(
          {
            refUpdates: [{ name: refName, oldObjectId }],
            commits: [
              {
                comment: commitMessage,
                changes: [
                  {
                    changeType: action === "create" ? VersionControlChangeType.Add : VersionControlChangeType.Edit,
                    item: { path: filePath },
                    newContent: { content, contentType: ItemContentType.RawText },
                  },
                ],
              },
            ],
          },
          repositoryId,
          project
        );

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ pushId: push.pushId, commitId: push.commits?.[0]?.commitId, branchName, path: filePath }, null, 2),
            },
          ],
        };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
        return { content: [{ type: "text", text: `Error writing repository file: ${errorMessage}` }], isError: true };
      }
    }
  );
  repoFileWriteTool.update({ title: "Create or update repository file" });

  // --- repo_search_commits ---------------------------------------------------
  const historyModes = {
    simplifiedHistory: GitHistoryMode.SimplifiedHistory,
    firstParent: GitHistoryMode.FirstParent,
    fullHistory: GitHistoryMode.FullHistory,
    fullHistorySimplifyMerges: GitHistoryMode.FullHistorySimplifyMerges,
  };
  const repoSearchCommitsTool = server.tool(
    REPO_TOOLS.repo_search_commits,
    "Search commit messages, or list commits that changed a file or folder by specifying itemPath.",
    {
      searchText: z.string().optional().describe("Keywords to search for in commit messages. Required unless itemPath is provided."),
      itemPath: z.string().min(1).optional().describe("Repository-relative file or folder path. Requires a single repository and cannot be combined with searchText, orderBy, or includeFacets."),
      historyMode: z.enum(["simplifiedHistory", "firstParent", "fullHistory", "fullHistorySimplifyMerges"]).optional().describe("Git history mode for itemPath. Defaults to simplifiedHistory."),
      includeWorkItems: z.boolean().optional().describe("Include work items linked to each commit. Used with itemPath."),
      project: z
        .union([z.string().transform(/* istanbul ignore next */ (value) => [value]), z.array(z.string())])
        .optional()
        .describe("The names of the projects to search within. For itemPath, specify one project when using a repository name."),
      repository: z.array(z.string()).optional().describe("The names of the repositories to search within. For itemPath, provide one repository name or ID."),
      branch: z.array(z.string()).optional().describe("The names of the repository branches to search within."),
      author: z.array(z.string()).optional().describe("The names of the commit authors to search for. Only full display names are supported."),
      commitStartDate: z.string().optional().describe("Filter commits from this date (format: 'YYYY-MM-DD' or 'YYYY-MM-DDTHH:MM:SS')"),
      commitEndDate: z.string().optional().describe("Filter commits up to this date (format: 'YYYY-MM-DD' or 'YYYY-MM-DDTHH:MM:SS')"),
      orderBy: z.enum(["ASC", "DESC"]).optional().describe("Sort commits by date: 'ASC' for oldest-first, 'DESC' for newest-first."),
      includeFacets: z.boolean().default(false).describe("Include facets in the search results"),
      skip: z.coerce.number().default(0).describe("Number of results to skip"),
      top: z.coerce.number().default(10).describe("Maximum number of results to return"),
    },
    async ({ searchText, itemPath, historyMode, includeWorkItems, project, repository, branch, author, commitStartDate, commitEndDate, orderBy, includeFacets, skip, top }) => {
      if (itemPath !== undefined) {
        if (repository?.length !== 1 || !repository[0] || (project?.length ?? 0) > 1 || (branch?.length ?? 0) > 1 || (author?.length ?? 0) > 1) {
          return { content: [{ type: "text", text: "itemPath requires one repository (name or ID) and accepts at most one project, branch, and author." }], isError: true };
        }
        if (searchText !== undefined || orderBy !== undefined || includeFacets) {
          return { content: [{ type: "text", text: "itemPath cannot be combined with searchText, orderBy, or includeFacets: true." }], isError: true };
        }

        const connection = await connectionProvider();
        const gitApi = await connection.getGitApi();
        const results = await gitApi.getCommits(
          repository[0],
          {
            itemPath,
            historyMode: historyMode === undefined ? undefined : historyModes[historyMode],
            includeWorkItems,
            itemVersion: buildVersionDescriptor(branch?.[0]),
            author: author?.[0],
            fromDate: commitStartDate,
            toDate: commitEndDate,
          },
          project?.[0],
          skip,
          top
        );
        return { content: [{ type: "text", text: JSON.stringify({ count: results.length, results }, null, 2) }] };
      }

      if (searchText === undefined || historyMode !== undefined || includeWorkItems !== undefined) {
        return { content: [{ type: "text", text: "Provide searchText for commit message search. historyMode and includeWorkItems require itemPath." }], isError: true };
      }

      const accessToken = await tokenProvider();
      const url = `https://almsearch.dev.azure.com/${orgName}/_apis/search/commitSearchResults?api-version=${apiVersion}`;

      const requestBody: Record<string, unknown> = { searchText, includeFacets, $skip: skip, $top: top };

      const filters: Record<string, string[]> = {};
      if (project && project.length > 0) filters.projectName = project;
      if (repository && repository.length > 0) filters.repositoryName = repository;
      if (branch && branch.length > 0) filters.branchName = branch;
      if (author && author.length > 0) filters.authorName = author;
      if (commitStartDate) filters.commitStartDate = [commitStartDate];
      if (commitEndDate) filters.commitEndDate = [commitEndDate];

      requestBody.filters = filters;

      if (orderBy) {
        requestBody.$orderBy = [{ field: "commitDate", sortOrder: orderBy }];
      }

      const response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${accessToken}`,
          "User-Agent": userAgentProvider(),
        },
        body: JSON.stringify(requestBody),
      });

      if (!response.ok) {
        throw new Error(`Azure DevOps Commit Search API error: ${response.status} ${response.statusText}`);
      }

      const result = await response.text();
      return { content: [{ type: "text", text: result }] };
    }
  );
  repoSearchCommitsTool.update({ title: "Search commits" });

  // --- repo_pull_request_write -----------------------------------------------
  const repoPullRequestWriteTool = server.tool(
    REPO_TOOLS.repo_pull_request_write,
    "Write operations for pull requests. Use the action parameter to specify the operation.",
    {
      action: z
        .enum(["create", "update", "update_reviewers", "vote", "complete"])
        .describe(
          "The action to perform. Options: create (create a pull request), update (update a pull request, including setting autocomplete), update_reviewers (add or remove pull request reviewers), vote (cast a vote on a pull request), complete (complete a pull request only if the source commit matches lastMergeSourceCommit)."
        ),
      repositoryId: z.string().optional().describe("The ID or name of the repository. Required for all actions. When using a name instead of a GUID, project must also be provided."),
      pullRequestId: z.coerce.number().min(1).optional().describe("The ID of the pull request. Required for update, update_reviewers, vote, and complete."),
      project: z.string().optional().describe("Project ID or project name. Required when repositoryId is a name instead of a GUID."),
      sourceRefName: z.string().optional().describe("The source branch name (e.g., 'refs/heads/feature-branch'). Required for create."),
      targetRefName: z.string().optional().describe("The target branch name (e.g., 'refs/heads/main'). Required for create. Optional for update."),
      title: z.string().optional().describe("The title of the pull request. Required for create. Optional for update."),
      description: z.string().max(4000).optional().describe("The description of the pull request. Max 4000 characters. Used for create and update."),
      isDraft: z.boolean().optional().describe("Whether the pull request is a draft. Defaults to false for create. When omitted during update, the existing draft state is preserved."),
      workItems: z.string().optional().describe("Work item IDs to associate, space-separated. Used for create."),
      forkSourceRepositoryId: z.string().optional().describe("The ID of the fork repository. Used for create."),
      labels: z.array(z.string()).optional().describe("Array of label names. Used for create and update."),
      status: z.enum(["Active", "Abandoned"]).optional().describe("The new status. Used for update."),
      autoComplete: z.boolean().optional().describe("Set autocomplete when all requirements are met. Used for update."),
      mergeStrategy: z
        .enum(getEnumKeys(GitPullRequestMergeStrategy) as [string, ...string[]])
        .optional()
        .describe("The merge strategy. Used for update (autocomplete) and complete."),
      mergeCommitMessage: z.string().optional().describe("Commit message. Used for update (autocomplete) and complete."),
      deleteSourceBranch: z.boolean().optional().default(false).describe("Delete source branch after merge. Used for update (autocomplete) and complete."),
      transitionWorkItems: z.boolean().optional().default(true).describe("Transition work items after merge. Used for update (autocomplete) and complete."),
      bypassPolicy: z.boolean().optional().default(false).describe("Explicitly bypass branch policies on autocomplete. Used for update and requires bypassReason when true."),
      bypassReason: z.string().optional().describe("Reason for bypassing branch policies. Used for update only when bypassPolicy is true."),
      reviewerIds: z.array(z.string()).optional().describe("List of reviewer IDs. Required for update_reviewers."),
      reviewerAction: z.enum(["add", "remove"]).optional().describe("Whether to add or remove reviewers. Required for update_reviewers."),
      isRequired: z
        .boolean()
        .optional()
        .describe("Whether added reviewers are required. Used for update_reviewers when reviewerAction is add. Cannot change the required status of existing reviewers."),
      vote: z.enum(["Approved", "ApprovedWithSuggestions", "NoVote", "WaitingForAuthor", "Rejected"]).optional().describe("The vote to cast. Required for vote."),
      lastMergeSourceCommit: z.string().min(1).optional().describe("Expected source branch commit ID. Required for complete."),
    },
    async ({
      action,
      repositoryId,
      pullRequestId,
      project,
      sourceRefName,
      targetRefName,
      title,
      description,
      isDraft,
      workItems,
      forkSourceRepositoryId,
      labels,
      status,
      autoComplete,
      mergeStrategy,
      mergeCommitMessage,
      deleteSourceBranch,
      transitionWorkItems,
      bypassPolicy,
      bypassReason,
      reviewerIds,
      reviewerAction,
      isRequired,
      vote,
      lastMergeSourceCommit,
    }) => {
      try {
        const connection = await connectionProvider();
        const gitApi = await connection.getGitApi();

        if (action === "create") {
          if (!repositoryId) return { content: [{ type: "text", text: "repositoryId is required for create" }], isError: true };
          if (!sourceRefName) return { content: [{ type: "text", text: "sourceRefName is required for create" }], isError: true };
          if (!targetRefName) return { content: [{ type: "text", text: "targetRefName is required for create" }], isError: true };
          if (!title) return { content: [{ type: "text", text: "title is required for create" }], isError: true };

          const workItemRefs = workItems ? workItems.split(" ").map((id) => ({ id: id.trim() })) : [];
          const noDataErrorMessage =
            `Pull request creation returned no data and no matching PR was found. This often means repositoryId="${repositoryId}" was not resolvable. ` +
            "Try the repository GUID from repo_repository (list action) instead of the Project/RepoName slash format.";

          const forkSource: GitForkRef | undefined = forkSourceRepositoryId ? { repository: { id: forkSourceRepositoryId } } : undefined;
          const labelDefinitions: WebApiTagDefinition[] | undefined = labels ? labels.map((label) => ({ name: label })) : undefined;

          let pullRequest = await gitApi.createPullRequest(
            { sourceRefName, targetRefName, title, description, isDraft: isDraft ?? false, workItemRefs, forkSource, labels: labelDefinitions, supportsIterations: true },
            repositoryId,
            project
          );

          if (!pullRequest) {
            const prs = await gitApi.getPullRequests(repositoryId, { sourceRefName, targetRefName, status: PullRequestStatus.Active }, project, undefined, 0, 1);
            if (prs && prs.length > 0) {
              pullRequest = prs[0];
            } else {
              return { content: [{ type: "text", text: noDataErrorMessage }], isError: true };
            }
          }

          const trimmedPullRequest = trimPullRequest(pullRequest, true);
          return { content: [{ type: "text", text: JSON.stringify(trimmedPullRequest, null, 2) }] };
        }

        if (action === "update") {
          if (!repositoryId) return { content: [{ type: "text", text: "repositoryId is required for update" }], isError: true };
          if (!pullRequestId) return { content: [{ type: "text", text: "pullRequestId is required for update" }], isError: true };

          const updateRequest: Record<string, unknown> = {};

          if (title !== undefined) updateRequest.title = title;
          if (description !== undefined) updateRequest.description = description;
          if (isDraft !== undefined) updateRequest.isDraft = isDraft;
          if (targetRefName !== undefined) updateRequest.targetRefName = targetRefName;
          if (status !== undefined) {
            updateRequest.status = status === "Active" ? PullRequestStatus.Active.valueOf() : PullRequestStatus.Abandoned.valueOf();
          }

          if (autoComplete !== undefined) {
            if (autoComplete) {
              if (bypassPolicy && !bypassReason) {
                return { content: [{ type: "text", text: "bypassReason is required when bypassPolicy is true" }], isError: true };
              }

              const data = await getCurrentUserDetails(tokenProvider, connectionProvider, userAgentProvider);
              updateRequest.autoCompleteSetBy = { id: data.authenticatedUser.id };

              const completionOptions: GitPullRequestCompletionOptions = {
                deleteSourceBranch: deleteSourceBranch || false,
                transitionWorkItems: transitionWorkItems !== false,
                bypassPolicy: bypassPolicy === true,
              };

              if (mergeStrategy) completionOptions.mergeStrategy = GitPullRequestMergeStrategy[mergeStrategy as keyof typeof GitPullRequestMergeStrategy];
              if (mergeCommitMessage) completionOptions.mergeCommitMessage = mergeCommitMessage;
              if (bypassPolicy && bypassReason) completionOptions.bypassReason = bypassReason;

              updateRequest.completionOptions = completionOptions;
            } else {
              updateRequest.autoCompleteSetBy = null;
              updateRequest.completionOptions = null;
            }
          }

          if (Object.keys(updateRequest).length === 0 && !labels) {
            return {
              content: [{ type: "text", text: "Error: At least one field (title, description, isDraft, targetRefName, status, autoComplete options, or labels) must be provided for update." }],
              isError: true,
            };
          }

          if (labels) {
            const currentLabels = await gitApi.getPullRequestLabels(repositoryId, pullRequestId, project);
            for (const currentLabel of currentLabels) {
              if (currentLabel.id) await gitApi.deletePullRequestLabels(repositoryId, pullRequestId, currentLabel.id, project);
            }
            for (const label of labels) {
              await gitApi.createPullRequestLabel({ name: label }, repositoryId, pullRequestId, project);
            }
          }

          let updatedPullRequest;
          if (Object.keys(updateRequest).length > 0) {
            updatedPullRequest = await gitApi.updatePullRequest(updateRequest, repositoryId, pullRequestId, project);
          } else {
            updatedPullRequest = await gitApi.getPullRequest(repositoryId, pullRequestId, project);
          }

          const trimmedUpdatedPullRequest = trimPullRequest(updatedPullRequest, true);
          if (!trimmedUpdatedPullRequest) {
            return { content: [{ type: "text", text: "Pull request updated but API returned no data." }] };
          }

          return { content: [{ type: "text", text: JSON.stringify(trimmedUpdatedPullRequest, null, 2) }] };
        }

        if (action === "complete") {
          if (!repositoryId) return { content: [{ type: "text", text: "repositoryId is required for complete" }], isError: true };
          if (!pullRequestId) return { content: [{ type: "text", text: "pullRequestId is required for complete" }], isError: true };
          if (!lastMergeSourceCommit) return { content: [{ type: "text", text: "lastMergeSourceCommit is required for complete" }], isError: true };

          const completionOptions: GitPullRequestCompletionOptions = {
            deleteSourceBranch: deleteSourceBranch === true,
            transitionWorkItems: transitionWorkItems !== false,
          };
          if (mergeStrategy) completionOptions.mergeStrategy = GitPullRequestMergeStrategy[mergeStrategy as keyof typeof GitPullRequestMergeStrategy];
          if (mergeCommitMessage) completionOptions.mergeCommitMessage = mergeCommitMessage;

          const completedPullRequest = await gitApi.updatePullRequest(
            {
              status: PullRequestStatus.Completed.valueOf(),
              lastMergeSourceCommit: { commitId: lastMergeSourceCommit },
              completionOptions,
            },
            repositoryId,
            pullRequestId,
            project
          );

          const trimmedCompletedPullRequest = trimPullRequest(completedPullRequest, true);
          if (!trimmedCompletedPullRequest) {
            return { content: [{ type: "text", text: "Pull request completion returned no data." }] };
          }
          return { content: [{ type: "text", text: JSON.stringify(trimmedCompletedPullRequest, null, 2) }] };
        }

        if (action === "update_reviewers") {
          if (!repositoryId) return { content: [{ type: "text", text: "repositoryId is required for update_reviewers" }], isError: true };
          if (!pullRequestId) return { content: [{ type: "text", text: "pullRequestId is required for update_reviewers" }], isError: true };
          if (!reviewerIds || reviewerIds.length === 0) return { content: [{ type: "text", text: "reviewerIds is required for update_reviewers" }], isError: true };
          if (!reviewerAction) return { content: [{ type: "text", text: "reviewerAction is required for update_reviewers" }], isError: true };
          if (reviewerAction === "remove" && isRequired !== undefined) return { content: [{ type: "text", text: "isRequired can only be used when reviewerAction is add" }], isError: true };

          if (reviewerAction === "add") {
            let updatedReviewers: IdentityRefWithVote[];
            if (isRequired === undefined) {
              updatedReviewers = await gitApi.createPullRequestReviewers(
                reviewerIds.map((id) => ({ id })),
                repositoryId,
                pullRequestId,
                project
              );
            } else {
              const existingReviewers = await gitApi.getPullRequestReviewers(repositoryId, pullRequestId, project);
              const existingById = new Map<string, IdentityRefWithVote>();
              for (const reviewer of existingReviewers) {
                if (reviewer.id) existingById.set(reviewer.id.toLowerCase(), reviewer);
              }
              const uniqueIds = [...new Map(reviewerIds.map((id) => [id.toLowerCase(), id])).values()];
              const conflicts = uniqueIds.filter((id) => {
                const reviewer = existingById.get(id.toLowerCase());
                return reviewer && reviewer.isRequired !== isRequired;
              });
              if (conflicts.length > 0) {
                return { content: [{ type: "text", text: `Cannot change isRequired for existing reviewers: ${conflicts.join(", ")}.` }], isError: true };
              }

              updatedReviewers = [];
              for (const [index, reviewerId] of uniqueIds.entries()) {
                const existing = existingById.get(reviewerId.toLowerCase());
                if (existing) {
                  updatedReviewers.push(existing);
                  continue;
                }
                try {
                  updatedReviewers.push(await gitApi.createPullRequestReviewer({ id: reviewerId, vote: 0, isRequired }, repositoryId, pullRequestId, reviewerId, project));
                } catch (error) {
                  const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
                  return {
                    content: [
                      {
                        type: "text",
                        text: JSON.stringify(
                          {
                            error: errorMessage,
                            failedReviewerId: reviewerId,
                            completedReviewers: updatedReviewers,
                            remainingReviewerIds: uniqueIds.slice(index + 1),
                            message: "Check the pull request before retrying; the failed reviewer may have been added.",
                          },
                          null,
                          2
                        ),
                      },
                    ],
                    isError: true,
                  };
                }
              }
            }

            const trimmedResponse = updatedReviewers.map((item) => ({
              displayName: item.displayName,
              id: item.id,
              uniqueName: item.uniqueName,
              vote: item.vote,
              isRequired: item.isRequired,
              hasDeclined: item.hasDeclined,
              isFlagged: item.isFlagged,
            }));

            return { content: [{ type: "text", text: JSON.stringify(trimmedResponse, null, 2) }] };
          } else {
            for (const reviewerId of reviewerIds) {
              await gitApi.deletePullRequestReviewer(repositoryId, pullRequestId, reviewerId, project);
            }
            return { content: [{ type: "text", text: `Reviewers with IDs ${reviewerIds.join(", ")} removed from pull request ${pullRequestId}.` }] };
          }
        }

        if (action === "vote") {
          if (!repositoryId) return { content: [{ type: "text", text: "repositoryId is required for vote" }], isError: true };
          if (!pullRequestId) return { content: [{ type: "text", text: "pullRequestId is required for vote" }], isError: true };
          if (!vote) return { content: [{ type: "text", text: "vote is required for vote action" }], isError: true };

          const userDetails = await getCurrentUserDetails(tokenProvider, connectionProvider, userAgentProvider);
          const userId = userDetails.authenticatedUser.id;

          if (!userId) throw new Error("Could not determine authenticated user ID.");

          const voteMap: Record<string, number> = {
            Approved: 10,
            ApprovedWithSuggestions: 5,
            NoVote: 0,
            WaitingForAuthor: -5,
            Rejected: -10,
          };

          const existingReviewer = await gitApi.getPullRequestReviewer(repositoryId, pullRequestId, userId, project).catch((error) => {
            if (!(error instanceof Error) || !/not found|reviewer does not exist/i.test(error.message)) throw error;
            return undefined;
          });

          const reviewerPayload = {
            vote: voteMap[vote],
            id: userId,
            ...(existingReviewer?.isRequired !== undefined ? { isRequired: existingReviewer.isRequired } : {}),
          };

          await gitApi.createPullRequestReviewer(reviewerPayload as any, repositoryId, pullRequestId, userId, project);

          return { content: [{ type: "text", text: `Successfully cast vote '${vote}' on PR #${pullRequestId}.` }] };
        }

        return { content: [{ type: "text", text: `Unknown action: ${action}` }], isError: true };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
        return { content: [{ type: "text", text: `Error with pull request write operation: ${errorMessage}` }], isError: true };
      }
    }
  );
  repoPullRequestWriteTool.update({ title: "Manage pull requests" });

  // --- repo_pull_request_thread_write ----------------------------------------
  const repoPullRequestThreadWriteTool = server.tool(
    REPO_TOOLS.repo_pull_request_thread_write,
    "Write operations for pull request comment threads. Use the action parameter to specify the operation.",
    {
      action: z
        .enum(["create", "reply", "update", "update_status"])
        .describe(
          "The action to perform. Options: create (create a new comment thread on a pull request), reply (reply to a comment in a thread), update (update an existing comment), update_status (update the status of a comment thread)."
        ),
      repositoryId: z.string().describe("The ID or name of the repository. When using a name instead of a GUID, project must also be provided."),
      pullRequestId: z.coerce.number().min(1).describe("The ID of the pull request."),
      project: z.string().optional().describe("Project ID or project name. Required when repositoryId is a name instead of a GUID."),
      threadId: z.coerce.number().min(1).optional().describe("The ID of the thread. Required for reply, update, and update_status."),
      commentId: z.coerce.number().min(1).optional().describe("The ID of the comment to update. Required for update."),
      parentCommentId: z.coerce.number().int().min(1).optional().describe("The ID of the parent comment. Used for reply; defaults to 1."),
      content: z.string().optional().describe("The content of the comment. Required for create, reply, and update."),
      status: z
        .enum(getEnumKeys(CommentThreadStatus) as [string, ...string[]])
        .optional()
        .describe("The thread status. Used for create (defaults to 'Active'), optionally for reply, and required for update_status."),
      filePath: z.string().optional().describe("The file path for the comment thread. Used for create."),
      fullResponse: z.boolean().optional().default(false).describe("Return full JSON response. Used for reply and update."),
      rightFileStartLine: z.coerce.number().min(1).optional().describe("Start line in the right file. Used for create."),
      rightFileStartOffset: z.number().optional().describe("Start character offset in the right file. Used for create."),
      rightFileEndLine: z.number().optional().describe("End line in the right file. Used for create. Must be supplied together with rightFileEndOffset."),
      rightFileEndOffset: z.number().optional().describe("End character offset in the right file. Used for create. Must be supplied together with rightFileEndLine."),
      changeTrackingId: z.coerce.number().int().min(1).optional().describe("The file change tracking ID from the pull request iteration changes. Used for create."),
      firstComparingIteration: z.coerce.number().int().min(0).optional().describe("The iteration on the left side of the diff. Used for create."),
      secondComparingIteration: z.coerce.number().int().min(1).optional().describe("The iteration on the right side of the diff. Used for create."),
    },
    async ({
      action,
      repositoryId,
      pullRequestId,
      project,
      threadId,
      commentId,
      parentCommentId,
      content,
      status,
      filePath,
      fullResponse,
      rightFileStartLine,
      rightFileStartOffset,
      rightFileEndLine,
      rightFileEndOffset,
      changeTrackingId,
      firstComparingIteration,
      secondComparingIteration,
    }) => {
      try {
        const connection = await connectionProvider();
        const gitApi = await connection.getGitApi();

        if (action === "create") {
          if (!content) return { content: [{ type: "text", text: "content is required for create" }], isError: true };

          const normalizedFilePath = filePath && !filePath.startsWith("/") ? `/${filePath}` : filePath;
          const threadContext: CommentThreadContext = { filePath: normalizedFilePath };

          if (rightFileStartLine !== undefined) {
            if (rightFileStartLine < 1) return { content: [{ type: "text", text: "rightFileStartLine must be greater than or equal to 1." }], isError: true };
            threadContext.rightFileStart = { line: rightFileStartLine };
            if (rightFileStartOffset !== undefined) {
              if (rightFileStartOffset < 1) return { content: [{ type: "text", text: "rightFileStartOffset must be greater than or equal to 1." }], isError: true };
              threadContext.rightFileStart.offset = rightFileStartOffset;
            }
          }

          if (rightFileEndLine !== undefined) {
            if (rightFileStartLine === undefined) return { content: [{ type: "text", text: "rightFileEndLine must only be specified if rightFileStartLine is also specified." }], isError: true };
            if (rightFileEndLine < 1) return { content: [{ type: "text", text: "rightFileEndLine must be greater than or equal to 1." }], isError: true };
            if (rightFileEndOffset === undefined) return { content: [{ type: "text", text: "rightFileEndOffset must be specified if rightFileEndLine is specified." }], isError: true };
            threadContext.rightFileEnd = { line: rightFileEndLine };
            /* istanbul ignore else */
            if (rightFileEndOffset !== undefined) {
              if (rightFileEndOffset < 1) return { content: [{ type: "text", text: "rightFileEndOffset must be greater than or equal to 1." }], isError: true };
              threadContext.rightFileEnd.offset = rightFileEndOffset;
            }
          }

          if (rightFileEndOffset !== undefined && rightFileEndLine === undefined) {
            return { content: [{ type: "text", text: "rightFileEndLine must be specified if rightFileEndOffset is specified." }], isError: true };
          }

          if (rightFileStartLine !== undefined && rightFileStartOffset !== undefined) {
            if (rightFileEndLine === undefined || rightFileEndOffset === undefined) {
              return {
                content: [{ type: "text", text: "rightFileEndLine and rightFileEndOffset must both be specified when rightFileStartLine and rightFileStartOffset are both specified." }],
                isError: true,
              };
            }
          }

          if (rightFileStartLine !== undefined && rightFileEndLine !== undefined && rightFileStartLine === rightFileEndLine) {
            if (rightFileEndOffset !== undefined && rightFileStartOffset !== undefined && rightFileEndOffset < rightFileStartOffset) {
              return { content: [{ type: "text", text: "rightFileEndOffset must be greater than or equal to rightFileStartOffset when both are on the same line." }], isError: true };
            }
          }

          const iterationContextValues = [changeTrackingId, firstComparingIteration, secondComparingIteration];
          if (iterationContextValues.some((value) => value !== undefined) && iterationContextValues.some((value) => value === undefined)) {
            return {
              content: [{ type: "text", text: "changeTrackingId, firstComparingIteration, and secondComparingIteration must all be specified together." }],
              isError: true,
            };
          }

          const pullRequestThreadContext =
            changeTrackingId !== undefined && firstComparingIteration !== undefined && secondComparingIteration !== undefined
              ? { changeTrackingId, iterationContext: { firstComparingIteration, secondComparingIteration } }
              : undefined;
          const threadStatus = status === undefined ? CommentThreadStatus.Active : CommentThreadStatus[status as keyof typeof CommentThreadStatus];

          const thread = await gitApi.createThread({ comments: [{ content, commentType: 1 }], threadContext, pullRequestThreadContext, status: threadStatus }, repositoryId, pullRequestId, project);

          return { content: [{ type: "text", text: JSON.stringify(trimPullRequestThread(thread), null, 2) }] };
        }

        if (action === "reply") {
          if (!threadId) return { content: [{ type: "text", text: "threadId is required for reply" }], isError: true };
          if (!content) return { content: [{ type: "text", text: "content is required for reply" }], isError: true };

          const comment = await gitApi.createComment({ content, commentType: 1, parentCommentId: parentCommentId ?? 1 }, repositoryId, pullRequestId, threadId, project);

          if (!comment) {
            return { content: [{ type: "text", text: `Error: Failed to add comment to thread ${threadId}. The comment was not created successfully.` }], isError: true };
          }

          if (status !== undefined) {
            let statusUpdateError: string | undefined;
            let resultingThreadStatus: CommentThreadStatus | undefined;
            try {
              const thread = await gitApi.updateThread({ status: CommentThreadStatus[status as keyof typeof CommentThreadStatus] }, repositoryId, pullRequestId, threadId, project);
              if (!thread) {
                statusUpdateError = `Thread ${threadId} was not updated successfully.`;
              } else {
                resultingThreadStatus = thread.status;
              }
            } catch (error) {
              statusUpdateError = error instanceof Error ? error.message : "Unknown error occurred";
            }

            if (statusUpdateError !== undefined) {
              return {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify(
                      {
                        message: `Comment ${comment.id} was posted successfully, but the thread status update failed. Do not retry the reply.`,
                        comment: trimComment(comment),
                        statusUpdate: {
                          succeeded: false,
                          requestedStatus: status,
                          error: statusUpdateError,
                        },
                      },
                      null,
                      2
                    ),
                  },
                ],
                isError: true,
              };
            }

            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify(
                    {
                      comment: trimComment(comment),
                      status: resultingThreadStatus,
                    },
                    null,
                    2
                  ),
                },
              ],
            };
          }

          if (fullResponse) return { content: [{ type: "text", text: JSON.stringify(comment, null, 2) }] };

          return { content: [{ type: "text", text: JSON.stringify(trimComment(comment), null, 2) }] };
        }

        if (action === "update") {
          if (!threadId) return { content: [{ type: "text", text: "threadId is required for update" }], isError: true };
          if (!commentId) return { content: [{ type: "text", text: "commentId is required for update" }], isError: true };
          if (!content) return { content: [{ type: "text", text: "content is required for update" }], isError: true };

          const comment = await gitApi.updateComment({ content }, repositoryId, pullRequestId, threadId, commentId, project);

          if (!comment) {
            return { content: [{ type: "text", text: `Error: Failed to update comment ${commentId} in thread ${threadId}. The comment was not updated successfully.` }], isError: true };
          }

          if (fullResponse) return { content: [{ type: "text", text: JSON.stringify(comment, null, 2) }] };

          return { content: [{ type: "text", text: `Comment ${commentId} successfully updated in thread ${threadId}.` }] };
        }

        if (action === "update_status") {
          if (!threadId) return { content: [{ type: "text", text: "threadId is required for update_status" }], isError: true };
          if (!status) return { content: [{ type: "text", text: "status is required for update_status" }], isError: true };

          const updateRequest: Record<string, unknown> = {
            status: CommentThreadStatus[status as keyof typeof CommentThreadStatus],
          };

          const thread = await gitApi.updateThread(updateRequest, repositoryId, pullRequestId, threadId, project);

          if (!thread) {
            return { content: [{ type: "text", text: `Error: Failed to update thread ${threadId}. The thread was not updated successfully.` }], isError: true };
          }

          return { content: [{ type: "text", text: JSON.stringify(trimPullRequestThread(thread), null, 2) }] };
        }

        return { content: [{ type: "text", text: `Unknown action: ${action}` }], isError: true };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
        return { content: [{ type: "text", text: `Error with pull request thread write operation: ${errorMessage}` }], isError: true };
      }
    }
  );
  repoPullRequestThreadWriteTool.update({ title: "Manage pull request threads and comments" });

  // --- repo_create_branch ----------------------------------------------------
  const repoCreateBranchTool = server.tool(
    REPO_TOOLS.repo_create_branch,
    "Create a new branch in the repository.",
    {
      repositoryId: z
        .string()
        .describe("The ID or name of the repository where the branch will be created. When using a repository name instead of a GUID, the project parameter must also be provided."),
      branchName: z.string().describe("The name of the new branch to create, e.g., 'feature-branch'."),
      sourceBranchName: z.string().optional().default("main").describe("The name of the source branch to create the new branch from. Defaults to 'main'."),
      sourceCommitId: z.string().optional().describe("The commit ID to create the branch from. If not provided, uses the latest commit of the source branch."),
      project: z.string().optional().describe("Project ID or project name. Required when repositoryId is a repository name instead of a GUID."),
    },
    async ({ repositoryId, branchName, sourceBranchName, sourceCommitId, project }) => {
      try {
        const connection = await connectionProvider();
        const gitApi = await connection.getGitApi();

        let commitId = sourceCommitId;

        if (!commitId) {
          const sourceRefName = `refs/heads/${sourceBranchName}`;
          try {
            const sourceBranch = await gitApi.getRefs(repositoryId, project, "heads/", false, false, undefined, false, undefined, sourceBranchName);
            const branch = sourceBranch.find((b) => b.name === sourceRefName);
            if (!branch || !branch.objectId) {
              return { content: [{ type: "text", text: `Error: Source branch '${sourceBranchName}' not found in repository ${repositoryId}` }], isError: true };
            }
            commitId = branch.objectId;
          } catch (error) {
            return { content: [{ type: "text", text: `Error retrieving source branch '${sourceBranchName}': ${error instanceof Error ? error.message : String(error)}` }], isError: true };
          }
        }

        const refUpdate = {
          name: `refs/heads/${branchName}`,
          newObjectId: commitId,
          oldObjectId: "0000000000000000000000000000000000000000",
        };

        try {
          const result = await gitApi.updateRefs([refUpdate], repositoryId, project);

          if (result && result.length > 0 && result[0].success) {
            return { content: [{ type: "text", text: `Branch '${branchName}' created successfully from '${sourceBranchName}' (${commitId})` }] };
          } else {
            const errorMessage = result && result.length > 0 && result[0].customMessage ? result[0].customMessage : "Unknown error occurred during branch creation";
            return { content: [{ type: "text", text: `Error creating branch '${branchName}': ${errorMessage}` }], isError: true };
          }
        } catch (error) {
          return { content: [{ type: "text", text: `Error creating branch '${branchName}': ${error instanceof Error ? error.message : String(error)}` }], isError: true };
        }
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
        return { content: [{ type: "text", text: `Error creating branch: ${errorMessage}` }], isError: true };
      }
    }
  );
  repoCreateBranchTool.update({ title: "Create repository branch" });
}

export { REPO_TOOLS, configureRepoTools };
