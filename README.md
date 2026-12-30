# Software Factory

One AI builds, the other checks, you sign off.

Takes an issue to a live release with AI doing the work and a person making the decisions. It runs on GitHub Actions, inside each project that uses it. For projects on GitLab, the AIs run on the owner's computer instead; that is new, and does less (see `docs/SETUP.md`).

1. **Ask:** the owner writes an issue and adds the `build` label.
2. **Build:** Claude Code writes the change and a bot opens a pull request. The owner can also have Codex build it, with the `build:codex` label and a program that runs on the owner's computer.
3. **Check:** the project's own tests run.
4. **Review:** the AI that did not write the change reviews it. A project can choose one AI for both; the review is then a separate session.
5. **Test:** Claude uses a private copy of the site in a real browser, tries everything the issue asked for, and reports what passed and failed, with screenshots. It never sees how the change was built.
6. **Fix:** when the checks, the review, and the test are all in, any problems go back to Claude in one go, three times at most. Then the owner decides. The owner can also comment `/fix` and what to change, twice at most.
7. **Test by hand, when needed:** a change labelled `needs-manual-test` cannot merge until the owner records that a person tested it. A new commit needs a new test.
8. **Approve:** only the owner merges. The work goes to the branch the project or the request names.
9. **Release:** the merge goes live and the live site is tested. If those tests fail, the previous version is put back.
10. **Watch:** the site is checked after every release and on a schedule. A problem opens an issue. The schedule asks for every half hour, but GitHub often delays or skips scheduled runs, so expect hours between checks. For quick outage alerts, use an uptime service as well.

## Safety

- Only the repository owner can start a build, and only from an issue they wrote.
- A project's settings are in `.github/factory.yml`. No AI can change them, and only the copy on the default branch counts.
- Work only starts from, and goes to, branches that need a pull request.
- The AI never holds a key that can change the repository. It hands over a patch, and a separate job checks and publishes it.
- Codex on the owner's computer works in its own copy of the project. It cannot read the owner's other files, use the internet, or use their sign-ins or saved permissions. The program that started it checks the changes, opens the pull request, and has Codex fix what Claude's review and the tests find.
- Automatic fixes stop after three rounds, when Claude has a question, or when the owner adds the `needs-owner` label. They never merge anything.
- The bot cannot change workflows, AI instructions, or anything else in `.github/`.
- There are no secrets here. Each project keeps its own in a GitHub environment that only its default branch can use.
- Projects pin an exact commit, so a change here reaches them only when their owner merges the update.

## What is in here

| Folder               | Contents                                                   |
| -------------------- | ---------------------------------------------------------- |
| `.github/workflows/` | The shared workflows (`checks.yml` is only for this repo)  |
| `scripts/`           | The decisions behind them, with tests                      |
| `prompts/`           | What the builder and reviewer are told                     |
| `templates/`         | Files to copy into a project (`templates-gitlab/`: GitLab) |
| `docs/SETUP.md`      | How to connect a project                                   |

Releases to GitHub Pages are supported now. Other platforms will be added when a project needs one.

## Using it

This repository is public so that its owner's projects can run it. It has no license, so please ask before reusing it.
