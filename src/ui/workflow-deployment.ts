import { randomBytes } from "node:crypto";
import YAML from "yaml";
import type { DeploymentWorkflow, WorkflowDeploymentProvider } from "../config.ts";
import { git } from "../exec.ts";
import { draftBase, fetchDraftBase, githubApi, githubOrigin, inspectLinkedPullRequest } from "./publication.ts";

export interface WorkflowDeploymentReview extends DeploymentWorkflow {
  token: string;
  provider: WorkflowDeploymentProvider;
  repository: string;
  branch: string;
  head: string;
  workflowId: number;
  branchRequest?: true;
  qaRunId?: number;
}

export type BranchDeploymentSource = Pick<WorkflowDeploymentReview, "repository" | "branch" | "head">;

export interface DeploymentWorkflowRun {
  id: number;
  url: string;
  status: string;
  conclusion?: string;
}

const apiVersion = ["--header", "X-GitHub-Api-Version: 2026-03-10"];
const githubRepoPath = (repository: string) => `repos/${new URL(repository).pathname.slice(1)}`;
const firebaseJob = "Firebase release";
const firebaseSteps = ["Validate candidate", "Publish Firebase", "Verify Firebase"];

export class WorkflowDeployments {
  constructor(private readonly signal: AbortSignal) {}

  async prepare(repo: string, pullRequest: string | undefined, provider: WorkflowDeploymentProvider, config: DeploymentWorkflow,
    source?: BranchDeploymentSource, productionEnvironment?: string):
    Promise<WorkflowDeploymentReview> {
    const repository = await githubOrigin(repo);
    if (!repository) throw new Error("Connect this repository to GitHub before deploying.");
    const { branch, head } = await draftBase(repo, repository, this.signal, source?.branch === "main" ? "main" : undefined);
    if (source) {
      if (repository !== source.repository || branch !== source.branch || head !== source.head) {
        throw new Error("The GitHub repository or branch changed. Request a fresh deployment review for the current commit.");
      }
    } else {
      if (!pullRequest) throw new Error("Link a merged pull request from this repository’s GitHub origin.");
      const pr = await inspectLinkedPullRequest(repo, repository, pullRequest, this.signal);
      if (pr?.state !== "merged" || pr.base !== branch || !pr.mergeCommit || !/^[a-f0-9]{40}$/.test(pr.mergeCommit)) {
        throw new Error("The linked pull request must be merged into the repository’s default branch.");
      }
      await fetchDraftBase(repo, { url: repository }, head, this.signal);
      if (!await git(["merge-base", "--is-ancestor", pr.mergeCommit, head], repo).then(() => true, () => false)) {
        throw new Error("The pull request’s merge commit is outside the current default branch history.");
      }
    }
    const api = githubApi(repo, this.signal, 12_000);
    const path = githubRepoPath(repository);
    const get = (endpoint: string, ...args: string[]) => api(endpoint, "--method", "GET", ...args).catch(() => undefined);
    const environments = productionEnvironment ? [config.environment, productionEnvironment] : [config.environment];
    const [metadata, workflow, ...verifiedEnvironments] = await Promise.all([
      get(`${path}/actions/workflows/${encodeURIComponent(config.workflow)}`, "--jq", 'select(.state == "active") | .id'),
      get(`${path}/contents/.github/workflows/${encodeURIComponent(config.workflow)}?ref=${head}`, "--header", "Accept: application/vnd.github.raw+json"),
      ...environments.map((name) => get(`${path}/environments/${encodeURIComponent(name)}`, "--jq", ".name")),
    ]);
    const workflowId = Number(metadata);
    if (!Number.isSafeInteger(workflowId) || workflowId < 1 || !workflow) {
      throw new Error("Shipyard couldn’t read an active deployment workflow on GitHub. Check the workflow filename and GitHub access.");
    }
    const inaccessible = environments.find((name, index) => name.toLowerCase() !== verifiedEnvironments[index]?.toLowerCase());
    if (inaccessible) {
      throw new Error(`Shipyard couldn’t verify GitHub Actions environment “${inaccessible}”. Check that it exists and is accessible.`);
    }
    validateDeploymentWorkflow(workflow, provider);
    return { ...config, token: randomBytes(24).toString("hex"), provider, repository, branch, head, workflowId,
      ...(source ? { branchRequest: true } : {}) };
  }

  async dispatch(repo: string, review: WorkflowDeploymentReview, config: DeploymentWorkflow | undefined, beforeDispatch: () => void) {
    if (config?.workflow !== review.workflow || config.environment !== review.environment || config.project !== review.project ||
        await githubOrigin(repo) !== review.repository) {
      throw new Error("The deployment configuration changed. Verify it again before approving.");
    }
    const current = await draftBase(repo, review.repository, this.signal, review.branchRequest && review.branch === "main" ? "main" : undefined);
    if (current.branch !== review.branch || current.head !== review.head) {
      throw new Error("The default branch moved after review. Verify the latest commit before approving.");
    }
    beforeDispatch();
    const api = githubApi(repo, this.signal, 30_000);
    try {
      const receipt = JSON.parse(await api(`${githubRepoPath(review.repository)}/actions/workflows/${review.workflowId}/dispatches`,
        "--method", "POST", ...apiVersion, "-f", `ref=${review.branch}`, "-f", `inputs[commit_sha]=${review.head}`,
        "-f", `inputs[environment]=${review.environment}`, ...(review.project ? ["-f", `inputs[firebase_project]=${review.project}`] : []),
        ...(review.qaRunId ? ["-f", `inputs[qa_run_id]=${review.qaRunId}`] : []),
        "--jq", "{workflow_run_id}")) as { workflow_run_id?: number };
      const id = receipt.workflow_run_id;
      if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) throw new Error("Missing workflow run ID");
      return { id, url: `${review.repository}/actions/runs/${id}`, status: "queued" };
    } catch {
      throw new Error("GitHub hasn’t confirmed whether the workflow started. Check the repository’s Actions history before starting another deployment.");
    }
  }

  async status(repo: string, review: WorkflowDeploymentReview, run: DeploymentWorkflowRun): Promise<DeploymentWorkflowRun> {
    const api = githubApi(repo, this.signal, 12_000);
    const response = await api(`${githubRepoPath(review.repository)}/actions/runs/${run.id}`, "--method", "GET", ...apiVersion,
      "--jq", "{head_sha, head_branch, workflow_id, event, status, conclusion, run_attempt, display_title}").catch(() => undefined);
    if (!response) return run;
    const data = JSON.parse(response);
    if (data.head_sha !== review.head || data.head_branch !== review.branch || data.workflow_id !== review.workflowId || data.event !== "workflow_dispatch") {
      return { ...run, status: "completed", conclusion: "reviewed commit or workflow did not match" };
    }
    if (review.provider === "firebase-workflow" && data.status === "completed" && data.conclusion === "success") {
      // GitHub can expose the workflow's default name while a run is queued.
      if (data.display_title !== `Firebase ${review.environment} | ${review.project} | ${review.head}`) {
        return { ...run, status: "completed", conclusion: "reviewed Firebase destination did not match" };
      }
      if (!Number.isSafeInteger(data.run_attempt) || data.run_attempt < 1) return run;
      const jobs = await api(`${githubRepoPath(review.repository)}/actions/runs/${run.id}/attempts/${data.run_attempt}/jobs?per_page=100`,
        "--method", "GET", ...apiVersion, "--jq", ".jobs").catch(() => undefined);
      if (!jobs) return run;
      const releaseJobs = (JSON.parse(jobs) as Array<{ name?: string; conclusion?: string; steps?: Array<{ name?: string; conclusion?: string }> }>)
        .filter(({ name }) => name === firebaseJob);
      if (releaseJobs.length !== 1 || releaseJobs[0]?.conclusion !== "success" ||
          !firebaseSteps.every((name) => releaseJobs[0]?.steps?.some((step) => step.name === name && step.conclusion === "success"))) {
        return { ...run, status: "completed", conclusion: "Firebase validation, publication or verification did not succeed" };
      }
    }
    return { ...run, status: typeof data.status === "string" ? data.status : run.status,
      conclusion: typeof data.conclusion === "string" ? data.conclusion : undefined };
  }
}

function validateDeploymentWorkflow(contents: string, provider: WorkflowDeploymentProvider) {
  const workflow = YAML.parse(contents);
  const inputs = workflow?.on?.workflow_dispatch?.inputs;
  const environmentInput = inputs?.environment;
  const jobs = Object.values(workflow?.jobs ?? {}) as Array<{
    name?: unknown; if?: unknown; environment?: unknown; strategy?: unknown; "continue-on-error"?: unknown;
    steps?: Array<{ name?: unknown; if?: unknown; "continue-on-error"?: unknown }>;
  }>;
  const environmentExpression = "${{ inputs.environment }}";
  const guard = /^\s*(?:\$\{\{\s*github\.sha\s*==\s*inputs\.commit_sha\s*\}\}|github\.sha\s*==\s*inputs\.commit_sha)\s*$/;
  const guarded = jobs.length && jobs.every((job) => typeof job?.if === "string" && guard.test(job.if));
  const bindsEnvironment = (job: (typeof jobs)[number]) => job?.environment === environmentExpression ||
    (job?.environment as { name?: unknown } | undefined)?.name === environmentExpression;
  const allowedInputs = provider === "firebase-workflow" ? ["commit_sha", "environment", "firebase_project", "qa_run_id"] : ["commit_sha", "environment"];
  const extraRequired = Object.entries(inputs ?? {}).some(([name, input]) =>
    !allowedInputs.includes(name) && (input as { required?: boolean; default?: unknown } | null)?.required === true &&
    (input as { default?: unknown }).default === undefined);
  if (inputs?.commit_sha?.required !== true || inputs.commit_sha.type !== "string" || environmentInput?.required !== true ||
      !["string", "environment"].includes(environmentInput.type) || extraRequired || !guarded || !jobs.some(bindsEnvironment)) {
    throw new Error("The workflow needs commit_sha and environment dispatch inputs, the reviewed commit guard on every job, and the selected GitHub environment on its deployment job.");
  }
  if (provider === "firebase-workflow") {
    if (inputs?.firebase_project?.required !== true || inputs.firebase_project.type !== "string") {
      throw new Error("The Firebase workflow needs a required firebase_project string input");
    }
    if (inputs?.qa_run_id?.type !== "string" || inputs.qa_run_id.required === true ||
        workflow?.["run-name"] !== "Firebase ${{ inputs.environment }} | ${{ inputs.firebase_project }} | ${{ inputs.commit_sha }}") {
      throw new Error("The Firebase workflow needs an optional qa_run_id input and a run name binding the environment, project and commit");
    }
    const releaseJobs = jobs.filter((job) => job?.name === firebaseJob);
    const job = releaseJobs[0];
    const checkpoints = Array.isArray(job?.steps) ? job.steps.filter(({ name }) => firebaseSteps.some((step) => step === name)) : [];
    if (releaseJobs.length !== 1 || !job || !bindsEnvironment(job) || job.strategy || job["continue-on-error"] ||
        checkpoints.length !== firebaseSteps.length || checkpoints.some((step, index) =>
          step.name !== firebaseSteps[index] || step.if !== undefined || step["continue-on-error"])) {
      throw new Error(`The Firebase workflow needs one environment-bound “${firebaseJob}” job with these required steps in order: ${firebaseSteps.join(", ")}.`);
    }
  }
}
