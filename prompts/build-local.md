You are running on the owner's computer, so a few things differ from the text above:

- Git's own files are read-only. Never run `git add`, `git commit`, `git rm`, or `git mv`.
  Delete and move files with ordinary file commands.
- On Windows, use `npm.cmd` and `npx.cmd`. PowerShell blocks plain `npm` and `npx` here.
- You have no network access. If a check needs it, or cannot run here, say so in `checked`.
  The pipeline runs every check again on the pull request.
- Work only in this folder. If something is blocked, do not look for a way around it.
