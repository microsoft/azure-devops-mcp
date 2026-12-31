# Toolset

This page lists all available tools provided by the local Azure DevOps MCP server. Use it as a reference to understand what each tool does, what parameters it requires, and how tools are organized by functional area. The names below are the tool names registered by the server; MCP clients may display them with an additional server-specific prefix.

Tools also advertise human-readable titles, such as "Get work items" and "Manage work items". Titles use sentence case and action-oriented wording; clients continue to call tools by the names below.

### Core

| Tool                                                | Description                            |
| --------------------------------------------------- | -------------------------------------- |
| [core_list_projects](#core_list_projects)           | List all projects in the organization  |
| [core_list_project_teams](#core_list_project_teams) | List teams within a project            |
| [core_get_identity_ids](#core_get_identity_ids)     | Retrieve identity IDs by search filter |

### Work

> **Note:** The work tools are being aligned with the [Azure DevOps remote MCP server](https://learn.microsoft.com/en-us/azure/devops/mcp-server/remote-mcp-server?view=azure-devops#work) tool structure.

| Tool                          | Action                     | Description                                                                             |
| ----------------------------- | -------------------------- | --------------------------------------------------------------------------------------- |
| [work](#work)                 | `list_iterations`          | List all iterations in a project                                                        |
| [work](#work)                 | `list_team_iterations`     | List iterations assigned to a team                                                      |
| [work](#work)                 | `get_team_settings`        | Get team settings including default iteration, backlog iteration, and default area path |
| [work](#work)                 | `get_team_capacity`        | Get team capacity for an iteration                                                      |
| [work](#work)                 | `get_iteration_capacities` | Get an iteration's capacity for all teams in the iteration and project                  |
| [work_iteration_write](#work) | `create`                   | Create iterations                                                                       |
| [work_iteration_write](#work) | `assign`                   | Assign iterations to a team                                                             |
| [work_capacity_write](#work)  | `update`                   | Update the team capacity of a team member for a specific iteration                      |

### Work Items

> **Note:** The work item tools are being aligned with the [Azure DevOps remote MCP server](https://learn.microsoft.com/en-us/azure/devops/mcp-server/remote-mcp-server?view=azure-devops#work-items) tool structure.

| Tool                                                                | Action                 | Description                                                             |
| ------------------------------------------------------------------- | ---------------------- | ----------------------------------------------------------------------- |
| [wit_work_item](#wit_work_item)                                     | `get`                  | Get a single work item by ID                                            |
| [wit_work_item](#wit_work_item)                                     | `get_batch`            | Retrieve multiple work items by IDs                                     |
| [wit_work_item](#wit_work_item)                                     | `list_comments`        | List comments on a work item                                            |
| [wit_work_item](#wit_work_item)                                     | `my`                   | List work items relevant to the authenticated user                      |
| [wit_work_item](#wit_work_item)                                     | `list_revisions`       | Get revision history of a work item                                     |
| [wit_work_item](#wit_work_item)                                     | `list_for_iteration`   | Get work items in a specific team iteration                             |
| [wit_work_item](#wit_work_item)                                     | `list_for_artifact`    | Find work items linked to artifact URIs                                 |
| [wit_work_item_type](#wit_work_item_type)                           | `get`                  | Get metadata for a work item type                                       |
| [wit_work_item_type](#wit_work_item_type)                           | `list_fields`          | List fields for a work item type, including optional allowed values     |
| [wit_work_item_type](#wit_work_item_type)                           | `get_field`            | Get a field for a work item type, including optional allowed values     |
| [wit_work_item_write](#wit_work_item_write)                         | `create`               | Create a new work item                                                  |
| [wit_work_item_write](#wit_work_item_write)                         | `update`               | Patch fields and relations; supports `test /rev` concurrency            |
| [wit_work_item_write](#wit_work_item_write)                         | `update_batch`         | Update multiple work items in one call                                  |
| [wit_work_item_write](#wit_work_item_write)                         | `add_child`            | Create child work items under a parent                                  |
| [wit_work_item_comment_write](#wit_work_item_comment_write)         | `add`                  | Add a comment to a work item                                            |
| [wit_work_item_comment_write](#wit_work_item_comment_write)         | `update`               | Update an existing comment on a work item                               |
| [wit_work_item_link_write](#wit_work_item_link_write)               | `link`                 | Link two work items together                                            |
| [wit_work_item_link_write](#wit_work_item_link_write)               | `unlink`               | Remove links from a work item                                           |
| [wit_work_item_link_write](#wit_work_item_link_write)               | `link_to_pull_request` | Link a work item to a pull request                                      |
| [wit_work_item_link_write](#wit_work_item_link_write)               | `add_artifact_link`    | Add a repository, branch, commit, or build artifact link to a work item |
| [wit_query](#wit_query)                                             | `get`                  | Get a work item query by ID or path                                     |
| [wit_query](#wit_query)                                             | `get_results`          | Execute a saved query and return results                                |
| [wit_query](#wit_query)                                             | `wiql`                 | Execute an ad-hoc WIQL query                                            |
| [wit_backlog](#wit_backlog)                                         | `list`                 | List backlog levels for a team                                          |
| [wit_backlog](#wit_backlog)                                         | `list_work_items`      | Get work items in a specific backlog level                              |
| [wit_backlog](#wit_backlog)                                         | `reorder`              | Reorder work items in a backlog or iteration                            |
| [wit_work_item_attachment](#wit_work_item_attachment)               |                        | Download a work item attachment; save locally or return as base64       |
| [wit_work_item_attachment_upload](#wit_work_item_attachment_upload) |                        | Upload a file as a new work item attachment without linking it          |
| [wit_work_item_attachment_link](#wit_work_item_attachment_link)     |                        | Link an uploaded attachment to a work item                              |

To migrate from `wit_work_item` with `action: "get_type"`, use `wit_work_item_type` with `action: "get"`, `project`, and `workItemType`. Unlike the old action, the new tool requires `project` and does not prompt for it.

### Repositories

> **Note:** The repository tools are being aligned with the [Azure DevOps remote MCP server](https://learn.microsoft.com/en-us/azure/devops/mcp-server/remote-mcp-server?view=azure-devops#repos) tool structure.

| Tool                                                              | Action                    | Description                                                             |
| ----------------------------------------------------------------- | ------------------------- | ----------------------------------------------------------------------- |
| [repo_repository](#repo_repository)                               | `get`                     | Get a repository by name or ID                                          |
| [repo_repository](#repo_repository)                               | `list`                    | List repositories in a project                                          |
| [repo_pull_request](#repo_pull_request)                           | `get`                     | Get a pull request by ID                                                |
| [repo_pull_request](#repo_pull_request)                           | `list`                    | List pull requests in a repository or project                           |
| [repo_pull_request](#repo_pull_request)                           | `list_by_commits`         | Find pull requests that contain specific commit IDs                     |
| [repo_pull_request](#repo_pull_request)                           | `list_policy_evaluations` | List branch policy evaluations for a pull request                       |
| [repo_pull_request_org](#repo_pull_request_org)                   |                           | List the authenticated user's active pull requests organization-wide    |
| [repo_pull_request_thread](#repo_pull_request_thread)             | `list`                    | List comment threads on a pull request                                  |
| [repo_pull_request_thread](#repo_pull_request_thread)             | `list_comments`           | List comments in a specific thread                                      |
| [repo_branch](#repo_branch)                                       | `get`                     | Get a branch by name                                                    |
| [repo_branch](#repo_branch)                                       | `list`                    | List branches in a repository                                           |
| [repo_branch](#repo_branch)                                       | `list_mine`               | List branches the current user has pushed to                            |
| [repo_file](#repo_file)                                           | `get_content`             | Get the text content of a file at a specific branch, tag, or commit     |
| [repo_file](#repo_file)                                           | `list_directory`          | List files and folders in a directory                                   |
| [repo_file_write](#repo_file_write)                               | `create`                  | Create a text file on an existing branch and commit the change          |
| [repo_file_write](#repo_file_write)                               | `update`                  | Update a text file on an existing branch and commit the change          |
| [repo_search_commits](#repo_search_commits)                       |                           | Search commit messages or list commits that changed a file or folder    |
| [repo_pull_request_write](#repo_pull_request_write)               | `create`                  | Create a pull request                                                   |
| [repo_pull_request_write](#repo_pull_request_write)               | `update`                  | Update a pull request, including setting autocomplete                   |
| [repo_pull_request_write](#repo_pull_request_write)               | `update_reviewers`        | Add or remove pull request reviewers                                    |
| [repo_pull_request_write](#repo_pull_request_write)               | `vote`                    | Cast a vote on a pull request                                           |
| [repo_pull_request_write](#repo_pull_request_write)               | `complete`                | Complete a pull request if the source commit is unchanged               |
| [repo_pull_request_thread_write](#repo_pull_request_thread_write) | `create`                  | Create a new comment thread on a pull request                           |
| [repo_pull_request_thread_write](#repo_pull_request_thread_write) | `reply`                   | Reply to a thread, optionally update its status, and return the comment |
| [repo_pull_request_thread_write](#repo_pull_request_thread_write) | `update`                  | Update an existing comment in a thread                                  |
| [repo_pull_request_thread_write](#repo_pull_request_thread_write) | `update_status`           | Update the status of a comment thread                                   |
| [repo_create_branch](#repo_create_branch)                         |                           | Create a branch                                                         |

For file or folder history, call `repo_search_commits` with `itemPath` (for example, `/src/app.ts`) and a single `repository` entry. Provide `project` if using a repository name. Omit `searchText`; use `includeWorkItems: true` to return linked work items and `historyMode` to control how Git history is walked. Use `top` and `skip` to paginate.

Use `repo_pull_request` with `get` and `includeChangedFiles: true` to return the selected iteration's source, target, and common commit IDs in `changedFilesSummary`. Set `iterationId` for a specific iteration; otherwise, the latest is used. When paging, pass the same iteration ID with `nextSkip` and `nextTop` to keep the comparison consistent.

Use `repo_pull_request` with `list_policy_evaluations`, `project`, and `pullRequestId` to inspect branch-policy results. Use `repo_pull_request_write` with `complete` and `lastMergeSourceCommit` to complete a PR only when the source branch still matches the reviewed commit. The complete action does not support policy bypass.

To add required reviewers, use `repo_pull_request_write` with `action: "update_reviewers"`, `reviewerAction: "add"`, `reviewerIds`, and `isRequired: true`. Set `isRequired: false` to add optional reviewers explicitly, or omit it to use the existing batch-add behavior. The same value applies to every reviewer in the request, and the response includes the API's `isRequired` value when available.

Existing reviewers are left unchanged when their required status matches. Requests to change an existing reviewer's required status are rejected to avoid potentially resetting votes. When adding multiple reviewers with `isRequired`, an error may follow earlier successful additions; check the pull request before retrying, as the failed request may also have succeeded.

### Pipelines

> **Note:** The pipeline tools are being aligned with the [Azure DevOps remote MCP server](https://learn.microsoft.com/en-us/azure/devops/mcp-server/remote-mcp-server?view=azure-devops#pipelines) tool structure.

| Tool                                          | Action               | Description                                         |
| --------------------------------------------- | -------------------- | --------------------------------------------------- |
| [pipelines_build](#pipelines_build)           | `list`               | List builds with optional filters                   |
| [pipelines_build](#pipelines_build)           | `get_status`         | Get status, issues, and report metadata for a build |
| [pipelines_build](#pipelines_build)           | `get_changes`        | Get commits and work items associated with a build  |
| [pipelines_build_log](#pipelines_build_log)   | `list`               | List available logs for a build                     |
| [pipelines_build_log](#pipelines_build_log)   | `get_content`        | Get the text content of a specific log by ID        |
| [pipelines_definition](#pipelines_definition) | `list`               | List pipeline definitions with optional filters     |
| [pipelines_definition](#pipelines_definition) | `list_revisions`     | List revision history for a pipeline definition     |
| [pipelines_run](#pipelines_run)               | `get`                | Get a single pipeline run                           |
| [pipelines_run](#pipelines_run)               | `list`               | List runs for a pipeline                            |
| [pipelines_artifact](#pipelines_artifact)     | `list`               | List artifacts for a build                          |
| [pipelines_artifact](#pipelines_artifact)     | `download`           | Download a named build artifact                     |
| [pipelines_write](#pipelines_write)           | `run_pipeline`       | Queue a new pipeline run                            |
| [pipelines_write](#pipelines_write)           | `create_pipeline`    | Create a new YAML pipeline definition               |
| [pipelines_write](#pipelines_write)           | `rename_pipeline`    | Rename an existing pipeline definition              |
| [pipelines_write](#pipelines_write)           | `update_build_stage` | Cancel, retry, or run a stage on an in-flight build |

### Test Plans

> **Note:** The test plan tools are being aligned with the [Azure DevOps remote MCP server](https://learn.microsoft.com/en-us/azure/devops/mcp-server/remote-mcp-server?view=azure-devops#test-plans) tool structure.

| Tool                                                    | Action              | Description                            |
| ------------------------------------------------------- | ------------------- | -------------------------------------- |
| [testplan](#testplan)                                   | `list_plans`        | List test plans in a project           |
| [testplan](#testplan)                                   | `list_suites`       | List test suites under a test plan     |
| [testplan](#testplan)                                   | `list_cases`        | List test cases under a test suite     |
| `test_results`                                          | `get_from_build_id` | Get test results for a specific build  |
| `test_results`                                          | `get_from_suite_id` | Get suite results from recent runs     |
| [testplan_test_plan_write](#testplan_test_plan_write)   | `create`            | Create a new test plan                 |
| [testplan_test_suite_write](#testplan_test_suite_write) | `create`            | Create a test suite within a test plan |
| [testplan_test_suite_write](#testplan_test_suite_write) | `add_test_cases`    | Add test cases to a test suite         |
| [testplan_test_case_write](#testplan_test_case_write)   | `create`            | Create a new test case work item       |
| [testplan_test_case_write](#testplan_test_case_write)   | `update_steps`      | Update steps of an existing test case  |

To migrate from the standalone test result tools, call `test_results` with `action: "get_from_build_id"` and `buildid`, or with `action: "get_from_suite_id"` and both `planId` and `suiteId`. Both actions still require `project` and return the same response shape as their standalone tools.

### Wiki

> **Note:** The wiki tools are being aligned with the [Azure DevOps remote MCP server](https://learn.microsoft.com/en-us/azure/devops/mcp-server/remote-mcp-server?view=azure-devops#wiki) tool structure.

| Tool                      | Action             | Description                                  |
| ------------------------- | ------------------ | -------------------------------------------- |
| [wiki](#wiki)             | `list_wikis`       | List all wikis in an organization or project |
| [wiki](#wiki)             | `get_wiki`         | Get details of a specific wiki               |
| [wiki](#wiki)             | `list_pages`       | List pages in a wiki                         |
| [wiki](#wiki)             | `get_page`         | Get wiki page metadata (without content)     |
| [wiki](#wiki)             | `get_page_content` | Retrieve wiki page content                   |
| [wiki_upsert_page](#wiki) |                    | Create or update a wiki page                 |

### Search

| Tool                                | Description                           |
| ----------------------------------- | ------------------------------------- |
| [search_code](#search_code)         | Search for code across repositories   |
| [search_wiki](#search_wiki)         | Search wiki pages by keywords         |
| [search_workitem](#search_workitem) | Search work items by text and filters |

### Advanced Security

| Tool                                                  | Description                                                                 |
| ----------------------------------------------------- | --------------------------------------------------------------------------- |
| [advsec_get_alerts](#advsec_get_alerts)               | Retrieve Advanced Security alerts for a repository                          |
| [advsec_get_alert_details](#advsec_get_alert_details) | Get detailed information about a specific security alert                    |
| advsec_download_sarif                                 | Download an AI Code submission's original SARIF as decompressed JSON        |
| advsec_list_draft_alerts                              | List one page of draft AI Code alerts, preserving its continuation token    |
| advsec_submit_triage_signals                          | Submit provider triage assessments and return the durable admission receipt |

The three triage tools call undocumented preview APIs using the existing authenticated Advanced Security connection; they do not require new SDK methods. Service availability, repository authorization, publisher restrictions, and feature flags still apply. An API may reject scoped tokens even when other Advanced Security tools work.

`advsec_download_sarif` accepts a positive `submissionId` and returns JSON text, not a saved file. It rejects compressed or decompressed reports larger than 8 MiB.

`advsec_list_draft_alerts` requires `project` and `repository`. Optional filters are `top` (1–5,000, default 100), `orderBy` (default `id`), `continuationToken`, `sarifSubmissionId`, `ref`, and up to 100 `alertIds` (which require `ref`). It returns `{ alerts, continuationToken }`; a null token means there is no next page.

`advsec_submit_triage_signals` requires `project`, `repository`, and a `submission` containing a provider `module` and 1–100 `assessments`. The contract version defaults to `forge.triage.submission/v1`. Supply canonical branch refs, UTC evaluation timestamps, provider classification/severity/disposition/urgency, evidence arrays, and provider extensions. Duplicate alert/ref pairs and oversized assessments are rejected. The returned `{ submissionId, assessmentCount }` is an admission receipt, not proof of completed processing. Repeated calls are not idempotent; do not automatically retry an uncertain submission.
