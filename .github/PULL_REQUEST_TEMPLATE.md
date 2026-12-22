<!--
Keep this PR a draft through implementation and review remediation.
Link the issue with `Refs #N` until the PR is ready for the owner's review; only then change it to `Closes #N`.
Replace the HTML comments as you fill the template in. Workflow: docs/development/github-workflow.md
-->

Refs #

<details>
<summary>Workflow for this PR</summary>

1. Feature branch from the latest `main`.
2. Incremental implementation, checks, focused commits and pushes.
3. Open or update a **draft** PR early; link the issue with `Refs #N` while work or review is ongoing.
4. ChatGPT reviews the actual PR diff and records findings on this PR.
5. Claude addresses findings in the same branch, replies to each comment, commits and pushes.
6. Review and remediation repeat until every finding is resolved or explicitly accepted by the owner.
7. Claude performs final acceptance-criteria verification and records the evidence here.
8. Only when ready for final review: change `Refs #N` to `Closes #N` and mark the PR ready for review.
9. The owner alone authorises the merge. Never merge, push to `main` or close issues without the owner's explicit approval.

Details: [docs/development/github-workflow.md](https://github.com/ashishpadave/google-sheets-mcp/blob/main/docs/development/github-workflow.md)
</details>

## Objective

<!-- One or two sentences: what this PR achieves for the linked issue. The issue stays the source of truth for scope. -->

## Scope and implementation

<!-- What was implemented, by commit or by area. Note any deviation from the issue's scope and who approved it. -->

## Architecture and decision records

<!-- ADRs or architecture documents added or changed, with links. Write "None" if none. -->

## Acceptance criteria

<!--
- Copy EVERY acceptance criterion from the linked issue, keeping its original numbering and wording.
- Give verification evidence for each criterion (command, test, result or link).
- Tick a criterion only when it is verified.
- Never omit a criterion. If one is not yet implemented or verified, keep it in the list, leave it unchecked and say why it is incomplete.
-->

- [ ] AC1: <!-- criterion, copied verbatim from the issue --> | Evidence: <!-- command, test, result or link; if incomplete, why -->

## Verification evidence

<!-- Exact commands and actual results. Record failed, skipped or unavailable checks and pre-existing failures separately. Never mark a check as passed unless it ran. -->

**Environment:** <!-- OS, runtime versions, commit SHA -->

| Command or check | Result |
|---|---|
|  |  |

## Known limitations and deferred work

<!-- Limitations, assumptions, deferred items (with follow-up issues if tracked) and open questions. Write "None" if none. -->

## Review status

<!-- Review happens on this PR: findings are PR comments or review threads, and each gets a reply with the fixing commit or the reason for no change. -->

| Round | Reviewer | Findings | State |
|---|---|---|---|
|  |  |  | <!-- Pending / In remediation / Resolved / Accepted by owner --> |

**Outstanding findings:** <!-- list them, or "None" -->

## Status

These are separate states. Completing one does not imply the next.

**Implementation complete** (Claude)
- [ ] The issue's scope is implemented on this feature branch, branched from the latest `main`
- [ ] Relevant checks pass, and their evidence is recorded above
- [ ] Documentation is updated where behaviour changed

**Review complete**
- [ ] Every review finding is resolved, or explicitly accepted by the owner
- [ ] Each review comment has a reply
- [ ] Final acceptance-criteria verification is recorded against the final commit

**Ready for the owner's review** (tick only when all of the above are ticked)
- [ ] `Refs #N` changed to `Closes #N`
- [ ] PR marked ready for review

**Owner acceptance** (owner only)
- [ ] Outcome verified and merge authorised by the owner
