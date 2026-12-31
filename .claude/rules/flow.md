# How work moves

Every change takes one of three lanes. Pick the smallest lane that fits.

| Lane                                                              | The requirement lives in                                         | Pull requests                                                                  | Check                                                         | The owner                             |
| ----------------------------------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------- | ------------------------------------- |
| **Small, no behaviour change** (performance, refactor, tooling, docs) | The GitHub issue: a "Done when" line and a task checklist        | One, into `main`, label `check:light`                                 | light                                                         | not needed                            |
| **Small behaviour change** (one capability, 5 tasks or fewer)     | An OpenSpec `light` change, archived in the same pull request    | One, into `main`, label `check:light`                                 | light                                                         | not needed                            |
| **Feature** (or anything that needs a design decision)            | An OpenSpec `spec-driven` change                                 | One small pull request per task, stacked on an integration branch              | light on each piece; full once, integration branch into `main` | approves the proposal; tests on staging |

Rules that hold in every lane:

- **Critical paths** (`CRITICAL_PATHS` in `flow.conf`) always get the full check into
  `main`, whatever the label, and a `CRITICAL PATH` line in the report.
- **Archive with the code.** An OpenSpec change is archived in the pull request that brings it
  into `main`, as its last commit (`openspec archive <name> -y`, then format the spec
  files it wrote): a `light` change in its one pull request, a feature in the pull request from
  its integration branch. A feature's proposal lives on its integration branch, so the base
  branch never holds an open change, and the check into `main` fails when it would. A
  fix found on staging afterwards is a new small change.
- **Each scenario is exactly one test.** No coverage targets. No test without a scenario or a
  bug behind it.
- **Every pull request gets one `reviewer` pass.** The reviewer checks the code against the
  requirement and says whether the owner must approve.
- **Merge when** the head commit has both comments and the reviewer says `Owner approval: no`:
  `Claude CI (...): PASS <commit>`, posted by the check, and `Claude review: approve <commit>`,
  posted by the coordinator with the reviewer's report.
- **No check comment means not checked:** push an empty commit to start the check again. A new
  commit after a review needs a new review.
- **Ask the owner only when** the reviewer says `Owner approval: yes`: the change is uncertain,
  complex, or does more than its requirement. A straightforward change that does exactly what
  was asked does not wait for the owner.
- **Never** merge into the production branch without the owner.
- In this repo the light check runs the whole test suite too (it takes seconds), so light and
  full run the same steps (`flow.conf`).
