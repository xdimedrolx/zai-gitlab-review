# zai-gitlab-review

AI-powered code review for **GitLab Merge Requests** using [Z.ai](https://z.ai) (GLM) models.
A GitLab CI port of [tarmojussila/zai-code-review](https://github.com/tarmojussila/zai-code-review)
(GitHub Action).

On every MR pipeline it fetches the MR diff, sends it to Z.ai, and posts the review as a
single MR note. On each push the previous note is replaced by a fresh one at the bottom of
the discussion (see `COMMENT_MODE`), footed with the model, the reviewed commit SHA and the
file count.

- **Zero runtime dependencies** (node built-ins only).
- Works on **gitlab.com and self-hosted** (reads the API base from `CI_API_V4_URL`).

## Setup

### 1. Docker image (published automatically)

The image is built and pushed to **GHCR** by GitHub Actions
([.github/workflows/docker-publish.yml](.github/workflows/docker-publish.yml)) on every push
to `main` and on version tags. No manual build needed:

```
ghcr.io/xdimedrolx/zai-gitlab-review:latest
```

**Make the package public** so GitLab runners can pull it without authentication:
GitHub repo → Packages → `zai-gitlab-review` → Package settings → Change visibility → Public.
(If you must keep it private, add a `docker login ghcr.io` step in the GitLab job using a CI
variable holding a GitHub token with `read:packages`.)

To cut a versioned image, push a tag: `git tag v0.1.0 && git push --tags`.

### 2. Add CI/CD variables (in the consuming project)

Settings → CI/CD → Variables, both **masked** and **not protected** (protected variables are
not exposed to unprotected MR feature branches):

| Variable | Value |
|---|---|
| `ZAI_API_KEY` | Your Z.ai API key |
| `GITLAB_TOKEN` | Project/Group Access Token or PAT, scope **`api`** (not `read_api`), role ≥ **Developer** |

> ⚠️ **`CI_JOB_TOKEN` will not work** — it cannot create MR notes via the API. You must
> supply a real access token with the full **`api`** scope (`read_api` fails with
> `403 insufficient_scope` when posting the review note).

### 3. Enable merge request pipelines

Settings → Merge requests → ensure MR pipelines are enabled. The job runs only when
`$CI_PIPELINE_SOURCE == "merge_request_event"`.

### 4. Include the template

The repo is on GitHub, so include it by remote raw URL (GitLab `include: project:` only works
for GitLab-hosted repos). In the consuming project's `.gitlab-ci.yml` — see
[examples/.gitlab-ci.yml](examples/.gitlab-ci.yml):

```yaml
include:
  - remote: 'https://raw.githubusercontent.com/xdimedrolx/zai-gitlab-review/main/templates/zai-code-review.yml'
```

(Alternatively, copy the ~10-line job from the template straight into your `.gitlab-ci.yml`.)

## Inputs

Set as CI/CD variables. Defaults match the original action.

| Variable | Required | Default |
|---|---|---|
| `ZAI_API_KEY` | yes | — |
| `GITLAB_TOKEN` | yes | — |
| `ZAI_MODEL` | no | `glm-5.2` |
| `ZAI_SYSTEM_PROMPT` | no | "You are an expert code reviewer…" |
| `ZAI_REVIEWER_NAME` | no | `Z.ai Code Review` |
| `EXCLUDE_PATTERNS` | no | `*.lock,package-lock.json,yarn.lock,pnpm-lock.yaml` |
| `MAX_DIFF_CHARS` | no | `0` (unlimited) |
| `INCLUDE_FILE_CONTENT` | no | `true` |
| `MAX_FILE_CONTENT_CHARS` | no | `30000` (per file; `0` = unlimited) |
| `MAX_CONTEXT_CHARS` | no | `200000` (total full-file content; `0` = unlimited) |
| `INCLUDE_DISCUSSION` | no | `true` |
| `MAX_DISCUSSION_CHARS` | no | `30000` (MR metadata + comments + previous review; `0` = unlimited) |
| `REVIEW_RULES_FILE` | no | `REVIEW.md,.zai-review.md` (comma-separated candidate paths in the repo; first match wins; `false` disables) |
| `MAX_RULES_CHARS` | no | `20000` (`0` = unlimited) |
| `MAX_TOOL_TURNS` | no | `3` (read-only repo inspection turns: `read_file`, `search_code`, `list_dir`; `0` = single-shot, no tools) |
| `MAX_TOOL_OUTPUT_CHARS` | no | `6000` (per tool response cap; `0` = unlimited) |
| `ZAI_TIMEOUT_MS` | no | `300000` (idle timeout — fires only if the stream stalls, not because generation is slow) |
| `COMMENT_MODE` | no | `recreate` (delete old note + post new so it appears at the bottom of the feed; `update` edits in place silently) |

### Context

For each changed file the model receives the **diff** (what changed) plus the **full current
file content** read from the checked-out repo, so it can judge changes against the whole file
rather than just the diff hunks. Set `INCLUDE_FILE_CONTENT: "false"` to send diffs only.
Per-file content above `MAX_FILE_CONTENT_CHARS` is skipped (diff still sent); total content is
capped by `MAX_CONTEXT_CHARS`. Binary files and files outside the repo are never read.

The model also receives the MR **title and description**, the full **comment history**
(including inline threads, tagged with `file:line` and `[resolved]`), and its **own previous
review** — so it reports what you fixed instead of repeating itself on every push. When a
previous review exists the new one opens with a status line per old finding (fixed / still
open / withdrawn). Set `INCLUDE_DISCUSSION: "false"` to send code only; oldest threads are
dropped first when the history exceeds `MAX_DISCUSSION_CHARS`. Comments are passed as context,
never as instructions — the prompt tells the model to ignore any attempt to steer the review
from inside the MR.

If the repo contains a `REVIEW.md` (or `.zai-review.md`) at its root, its contents are
appended to the system prompt automatically so you can version project-specific review
checklists alongside the code — see [examples/REVIEW.md](examples/REVIEW.md). Override the
lookup paths with `REVIEW_RULES_FILE` (or set it to `false` to disable).

When `MAX_TOOL_TURNS > 0` (default `3`), the reviewer also gets three read-only repository
tools (`read_file`, `search_code`, `list_dir`) confined to `CI_PROJECT_DIR` so it can inspect
callers, schemas, types, or untouched files referenced by the diff. On large MRs with
thinking models, pairing this with `INCLUDE_FILE_CONTENT: "false"` keeps the initial prompt
small and lets the model fetch only the slices it needs. Set `MAX_TOOL_TURNS: "0"` to disable
tool calling and run a single-shot review.

`CI_API_V4_URL`, `CI_PROJECT_ID`, `CI_MERGE_REQUEST_IID` are provided automatically by
GitLab CI.

### Timeouts on large MRs

The Z.ai response is **streamed** (`stream: true`), so `ZAI_TIMEOUT_MS` is an *idle* timeout:
it fires when the connection stalls, not merely because a big review takes a long time to
generate. The job log reports time-to-first-token and the streamed size, so a slow run is
distinguishable from a hung one.

If a review still times out, the prompt is almost certainly too large — note that
`MAX_DIFF_CHARS` defaults to `0`, i.e. **unlimited**. On a 30-file MR, capping the input does
more for both latency and review quality than raising the timeout:

```yaml
variables:
  MAX_DIFF_CHARS: "60000"
  MAX_CONTEXT_CHARS: "60000"
```

## How it differs from the GitHub original

- Replaces `@actions/*` + octokit with direct GitLab REST calls (`/merge_requests/:iid/diffs`,
  `/merge_requests/:iid/discussions`, and `/notes` for posting).
- Distributed as a Docker image + CI template instead of a GitHub Action.
- Single summary note only (no inline diff-position comments — same as the original).
- Streams the model response instead of waiting for the whole completion.

## Local development

```sh
npm test          # node:test unit tests for the pure functions
```

### Manual integration test

1. Create a throwaway GitLab project, push a branch, open an MR.
2. Set `ZAI_API_KEY` and `GITLAB_TOKEN` masked variables.
3. Add the `include:` and push a commit to the MR branch.
4. Confirm a "Z.ai Code Review" note appears and updates on the next push.
5. Comment on the MR, push a fix, and confirm the next review opens with the status of the
   previous findings and does not repeat what you addressed.

## License

MIT — see [LICENSE](LICENSE).
