# GitHub workflow

This repository uses a GitHub-first workflow. Issues hold scope and acceptance criteria. Pull requests hold the implementation, the verification evidence, the review findings and the remediation. Nobody should have to copy procedure into a prompt or relay summaries between tools: the issue and the PR are the record.

## Roles

| Role | Responsibility |
|---|---|
| **Owner** (repository owner) | Approves scope, makes engineering decisions, accepts the outcome and alone authorises merges |
| **Claude Code** | Implements the approved issue on a feature branch, runs checks, opens and maintains the draft PR, remediates review findings, records evidence |
| **ChatGPT** | Reviews the actual PR diff and records findings as GitHub PR comments or review threads. May also review requirements and architecture proposals |

AI-generated code and AI reviews are advisory until the owner verifies them. An AI approval or a passing build is not the owner's acceptance.

## Templates

| Template | Use it for |
|---|---|
| [Feature or engineering issue](../../.github/ISSUE_TEMPLATE/feature.yml) | A unit of implementation work: problem, scope, acceptance criteria, verification |
| [Architecture decision or proposal](../../.github/ISSUE_TEMPLATE/architecture.yml) | A decision that needs owner approval before work depends on it |
| [Pull request template](../../.github/PULL_REQUEST_TEMPLATE.md) | Every PR. GitHub fills it in automatically |

A blank issue is still available for questions and early notes.

## Lifecycle

### 1. Plan the issue

- Open the issue with the matching template. Only the objective (or, for a proposal, the context) is required, so an idea can be recorded before it is fully formed.
- Refine the issue in place until its scope and acceptance criteria are clear.
- **Implementation does not start until the owner has approved the scope and acceptance criteria.** The feature template has a readiness checkbox for this.
- An architecture proposal that the owner approves is recorded as an ADR in [`docs/architecture/decisions/`](../architecture/decisions/), normally as part of the implementing PR.

### 2. Branch

- Create a dedicated branch from the latest `origin/main`:
  - `feature/issue-<N>-<short-description>` for features and engineering work.
  - `fix/issue-<N>-<short-description>` for bug fixes.
- Never commit to `main` directly.

### 3. Implement incrementally

- Implement only the approved scope. If a requirement or an architectural decision has to change, stop and ask the owner; record the decision on the issue.
- Run the relevant checks as the work progresses (see [README → Test and check](../../README.md#test-and-check)).
- Make focused commits and push the feature branch.

### 4. Open a draft PR early

- Open the PR as a **draft** once the first meaningful change is pushed.
- Link the issue with `Refs #N` while work or review is ongoing. `Refs` is not a GitHub closing keyword, so merging cannot close the issue by accident.
- Fill in the template honestly: what is done, what is not, what was verified and how.
- Keep the PR a draft through implementation **and** review remediation.

### 5. Review on GitHub

- ChatGPT reviews the actual PR diff and repository files, not a summary.
- Findings are recorded on the PR: inline review threads for specific lines, PR comments for broader points.
- The PR's *Review status* section lists findings and their state.

### 6. Remediate in the same branch

- Address each finding in the same feature branch with focused commits.
- Reply to each comment or thread: what changed (with the commit), or why no change was made.
- Push. Do not force-push or rewrite the branch history without the owner's explicit approval.
- Repeat review and remediation until each finding is resolved, or the owner explicitly accepts it as it stands.

### 7. Final verification

- Claude verifies every acceptance criterion against the final branch state and records the commands, results and environment in the PR.
- Known limitations and deferred work are listed in the PR. Deferred work gets its own issue when the owner wants it tracked.

### 8. Ready for the owner's review

Only when implementation, review and final verification are all complete:

- Change `Refs #N` to `Closes #N` in the PR description.
- Mark the PR **Ready for review**.

`Closes #N` closes the issue automatically when the PR is merged, so it is added only at this point.

### 9. Merge

- **The owner alone authorises the merge.** Claude does not merge, push to `main` or close issues without the owner's explicit approval for that action.
- Approval for one action does not extend to the next.

## Three separate states

A PR moves through three states, and each one is recorded separately in the PR template:

1. **Implementation complete.** The scope is implemented and the checks pass. Recorded by Claude.
2. **Review complete.** Every finding is resolved or explicitly accepted by the owner, and final verification is recorded.
3. **Owner acceptance.** The owner has verified the outcome and approved the merge.

Completing one state does not imply the next.

## Notes and limitations

- GitHub fills in the PR template for PRs created on github.com. `gh pr create` offers it in its interactive editor (or with `--template`), but `--body` and `--fill` bypass it: start from a copy of the template and pass it with `--body-file`.
- Issue forms are rendered on github.com. `gh issue create` cannot fill in an issue form; use the web interface, or `gh issue create --web`.
- GitHub reads issue templates from the default branch only, so template changes take effect after they are merged.
- Once an issue is created from a form, its body is ordinary Markdown and is edited as such.
- Nothing here is enforced by CI or branch protection. The workflow relies on the roles above following it.
