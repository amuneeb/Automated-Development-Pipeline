# Connect a project

Do these in order. The project's owner does the steps marked **Owner**, because they involve signing in or handling keys.

## 1. Copy the files

Copy everything in `templates/` into the project, then:

- Replace `PIPELINE_COMMIT` with the full commit ID of the version to use, and `PIPELINE_VERSION` with its name.
- Replace `SITE_URL` with the live address, without a slash at the end.
- Change `checks.yml` and `AGENTS.md` to match the project's own commands.
- Set who builds, who reviews, and which branches to use in `.github/factory.yml`. See "Branches and AIs" below.
- Fill in `docs/specs/PROJECT.md`, the project's one-page brief. Each feature then gets its own spec beside it, copied from `TEMPLATE.md`. Small fixes need no spec.
- Ask the owner for this project's own limits, and put them in `docs/memory/LIMITS.md`: what the project may cost, how fast it must be, and what it must always or never do. Both AIs follow it, and neither can change it. Leave `LESSONS.md` empty; the AIs add to it.
- If testers have a place to try a change before it goes live, give its address to `manual-test.yml` as the input `test-site`.
- If the site is not built into `out`, or uses other commands, set `site-folder`, `setup-command`, and `build-command` in `ai-test.yml`. The AI test needs a site that builds to plain files. Leave `ai-test.yml` out of other projects, and set `uses-ai-test: false` in `fix-loop.yml` there.
- Leave out `deploy.yml` and `monitor.yml` if the project does not release to GitHub Pages.

The defaults suit a Node project at the top of the repository. The inputs at the top of each shared workflow show what can be changed.

## 2. Create the labels

```bash
gh label create build --color 1D76DB --description "Start a build with the project's default AI"
gh label create build:claude --color 1D76DB --description "Start a build with Claude Code"
gh label create build:codex --color 1D76DB --description "Start a build with Codex"
gh label create architecture --color 5319E7 --description "Needs an approved design before coding"
gh label create needs-manual-test --color FBCA04 --description "A person must test this before release"
gh label create priority:high --color B60205 --description "Goes first in the queue"
gh label create author:claude --color C5DEF5 --description "Written by Claude Code (set by the pipeline)"
gh label create author:codex --color C5DEF5 --description "Written by Codex (set by the pipeline)"
gh label create needs-owner --color D93F0B --description "Waiting for the owner to decide (set by the pipeline)"
gh label create sensitive-files --color D93F0B --description "Touches files that need a closer look (set by the pipeline)"
```

## 3. Create the bot (Owner)

One private GitHub App per GitHub account, installed only on the projects that use the pipeline. It needs these repository permissions and nothing else: Contents, Issues, and Pull requests, all read and write. It needs no webhook.

## 4. Add the keys (Owner)

Create an environment named `ai-builder` that only the default branch can use, with:

| Kind     | Name                       | Value                                       |
| -------- | -------------------------- | ------------------------------------------- |
| Secret   | `CLAUDE_CODE_OAUTH_TOKEN`  | From `claude setup-token`; lasts one year   |
| Secret   | `PIPELINE_APP_PRIVATE_KEY` | The bot's private key                       |
| Secret   | `OPENAI_API_KEY`           | Optional; see below                         |
| Variable | `PIPELINE_APP_CLIENT_ID`   | The bot's client ID                         |
| Variable | `PIPELINE_APP_SLUG`        | The bot's name as it appears in its address |

Without `OPENAI_API_KEY`, connect Codex's own GitHub reviews to the project instead.

## 5. Protect main, and every other branch the work goes to

Require a pull request, the `checks` status, an up-to-date branch, and one approval. Let only repository admins bypass the approval, and only through a pull request. Block force pushes and deletion.

Use a ruleset, and give each branch named in `start_from` or `merge_into` one too, now or in a later request. The pipeline refuses a branch other than the default one without a ruleset that requires a pull request, at least one approval, and a new approval after each push, because its code runs near the owner's keys.

Once `manual-test.yml` is on `main`, run it by hand, then require the `Manual test` status too. Requiring it earlier would block every pull request.

The pipeline copies `needs-manual-test` from an issue to its pull request. Only the owner can call off a test: remove the label from the issue first, then from the pull request. If anyone else removes it, the pipeline puts it back.

## 6. Prove it

- Open a pull request that fails a check, and confirm it cannot merge.
- Label a small issue `build`, and follow it to a merge.
- Open a draft pull request with a deliberate fault that the project's own checks miss, run the AI test on it by hand, and confirm it reports the fault. Close it afterwards.
- Let a review or test find a problem in a pull request the bot opened, and confirm that one automatic fix starts.
- Add `needs-manual-test` to a pull request, and confirm it cannot merge until you comment `/tested pass` and who tested it.
- Run the deploy workflow with `drill`, and confirm the previous version comes back.
- Run the monitor with `drill`, and confirm an issue opens, then closes after a normal run.

## Branches and AIs

`.github/factory.yml` holds the project's choices. Only the owner changes it, and only the copy on the default branch counts. Without the file, the defaults apply.

| Setting       | Meaning                                                               | Default                    |
| ------------- | --------------------------------------------------------------------- | -------------------------- |
| `builder`     | Who the `build` label starts: `claude` or `codex`                     | `claude`                   |
| `reviewer`    | `other` (the AI that did not build it), `claude`, or `codex`          | `other`                    |
| `start_from`  | The branch the work starts from                                       | The same as `merge_into`   |
| `branch_name` | The name of each new branch, with `{number}`, `{name}` or `{builder}` | `{builder}/issue-{number}` |
| `merge_into`  | The branch the work goes to once the owner approves it                | The default branch         |

A request can choose its own branches with a block like this in the issue. It cannot choose the AIs.

````markdown
```factory
start_from: develop
branch_name: feature/login
merge_into: develop
```
````

- To add to a branch that already exists, name it as `merge_into`. The work is done on a new branch and reaches it through a pull request.
- The pipeline never replaces a branch it did not name itself. If `branch_name` is taken, it stops and says so.
- The deploy workflow decides what goes live, not this file. Merging into the branch that `deploy.yml` lists releases it; merging elsewhere does not.
- GitHub closes an issue by itself only when the work reaches the default branch. Close the others by hand.
- For Claude alone, set `reviewer: claude`. For Codex alone, set `builder: codex` and `reviewer: codex`, and turn on Codex's GitHub reviews. Claude still does the AI test there, unless you leave out `ai-test.yml`.

## Building with Codex (optional)

Codex builds on the owner's computer, signed in with their ChatGPT account. It needs Node, Git, the GitHub CLI signed in as the project's owner, and the ChatGPT desktop app on Windows or the Codex CLI elsewhere. It has only been tried on Windows, where it needs Codex's MXC sandbox.

Add `build:codex` to an issue you wrote, or `build` if Codex is the project's builder, then run this from a copy of this repository:

```bash
npm ci
node scripts/local.mjs OWNER/REPO
```

Each run does one thing: it fixes a pull request that Codex built, or else builds the oldest waiting issue. If Codex has a question or cannot finish, it comments on the issue or pull request and adds `needs-owner`. On a pull request, answer in a comment, then remove that label. If anyone else ever removes it, Codex stops working on that pull request. It also does so after 100 comments.

A fix starts once the checks, the project's review, and the AI test are done and one of them found a problem. After three fixes, the owner decides. `/fix` does not work on Codex's pull requests.

- Codex only starts if you alone wrote, edited, and labelled the issue. It ignores comments that anyone else wrote or edited.
- Codex cannot read anything outside the project, and has no internet access.
- Packages are installed without their own setup scripts.
- Codex does not use your personal skills. If you have a personal `AGENTS.md` in Codex's own folder, the program stops, because Codex would load it. Checks that need it, such as a site build that downloads fonts, run only on the pull request.
- Codex only fixes a pull request if every commit on it came from this program on this computer, and if it does not change the project's packages.
- To run it by itself, start it from a scheduled task, for example every 15 minutes. Only one run works at a time.
- OpenAI recommends an API key for automation. Never put a ChatGPT sign-in on a build server.

## Projects on GitLab

This is new. It has been tried on one small project on GitLab.com.

GitLab runs the project's own checks. Everything else runs on the owner's computer, with `scripts/local.mjs`: Claude or Codex builds, the reviewer the project chose reviews, and problems go back to the builder, three times at most. No AI's key is ever stored in GitLab. Each run does one thing, so run it from a scheduled task.

1. Copy `templates/` without its `.github` folder, then everything in `templates-gitlab/`. Fit `.gitlab-ci.yml` to the project, and set the choices in `.gitlab/factory.yml`. They mean the same as in "Branches and AIs" above.
2. Create the labels in section 2 in GitLab.
3. Protect the default branch and every branch the work goes to. Set "Allowed to push and merge" to "No one", and "Allowed to merge" to "Maintainers". The pipeline refuses any branch other than the default one that is not protected this way, or that anyone but the owner could merge into. GitLab's free plan cannot require an approval, so let nobody else be a maintainer or owner of the project. Under Merge requests, require that pipelines succeed.
4. **Owner:** install [glab](https://gitlab.com/gitlab-org/cli), GitLab's own command line program, and sign in with `glab auth login`. The pipeline treats this account as the owner. GitLab asks new accounts to verify who they are before it runs any checks; until then, each merge request waits.
5. **Owner:** if Claude builds or reviews, sign it in for this program alone. It then sees none of the owner's own settings. The folder is `%LOCALAPPDATA%\software-factory\claude`; run `claude auth login` with `CLAUDE_CONFIG_DIR` set to it.
6. Write an issue as the owner, add `build`, `build:claude`, or `build:codex`, then run:

```bash
node scripts/local.mjs gitlab.com/GROUP/PROJECT
```

What is different from GitHub:

- Claude cannot run commands here, because it cannot isolate them on Windows. It relies on the project's checks to find failures, and gets the end of their log to fix them. Keep secrets out of that log. Codex can run the checks itself.
- There is no AI test in a browser, and no release, rollback, or monitoring. The project's own setup does those.
- Nothing holds a merge request back for `needs-manual-test`. The owner checks that before merging. GitLab's free plan cannot require an approval either.
- `/fix` does not work. Answer in a comment, then remove `needs-owner`.
- If anyone else changes the issue in any way, the build does not start. Comments that were edited are ignored, even the owner's.

To support another service, add a file to `scripts/hosts/` with the same functions as the ones there.

## If this repository is ever renamed

GitHub does not redirect workflow calls to the new address, so every connected project stops building and releasing until its workflows use it. Open a pull request with the new address in each project first, rename, then merge those pull requests straight away.
