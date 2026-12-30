// Decisions and wording for fixing Codex's pull requests on the owner's computer. No
// network access, so it can be tested. Claude's pull requests use fix-loop-lib.mjs.
import { changesPackages } from "./ai-build-lib.mjs";
import { MARK, onlyEditedBy, SELF } from "./codex-build-lib.mjs";
import {
  CODEX,
  codexIsDone,
  codexProblem,
  ownProblems,
  ownReview,
} from "./fix-loop-lib.mjs";
import { MAX_ROUNDS } from "./limits.mjs";

export const ACTIONS = "github-actions[bot]";

/**
 * This program's note about a pull request it opened, or undefined for any other. The
 * records are this program's own notes on this computer, one line of JSON for each pull
 * request it opened. What the pull request says about itself could mislead.
 */
export function recordFor(
  { number, base, head, user },
  { repo, owner, records },
) {
  if (head.repo?.full_name !== repo || user.login !== owner) return undefined;
  return records
    .filter(Boolean)
    .map((line) => ({ builder: "codex", ...JSON.parse(line) }))
    .find(
      (record) =>
        record.number === number &&
        record.work === head.ref &&
        record.into === base.ref,
    );
}

/** A pull request's comments and removed labels, with who was behind each. */
export const PULL_QUERY = `
  query($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) {
        timelineItems(last: 100, itemTypes: [UNLABELED_EVENT]) {
          filteredCount
          nodes { ... on UnlabeledEvent { actor { login } label { name } } }
        }
        comments(last: 100) {
          totalCount
          nodes {
            body
            author { __typename login }
            userContentEdits(first: 100) { totalCount nodes { editor { login } } }
          }
        }
      }
    }
  }`;

const CODEX_LOGIN = CODEX.replace("[bot]", "");

/** Codex's and the owner's review comments, without any that someone else edited. */
export const readThreads = (threads, owner) =>
  threads
    .map(({ comments: { nodes }, ...thread }) => ({
      ...thread,
      comments: {
        nodes: nodes.filter(
          ({ author, userContentEdits }) =>
            author &&
            (author.login === owner ||
              (author.__typename === "Bot" && author.login === CODEX_LOGIN)) &&
            onlyEditedBy(author.login, userContentEdits),
        ),
      },
    }))
    .filter(({ comments }) => comments.nodes.length > 0);

/**
 * The comments that only the owner, this program, Codex's GitHub reviews, or this
 * repository's own workflows wrote. Collaborators can edit anyone's comments, so edited ones are left out.
 */
export const readComments = (nodes, owner) =>
  nodes
    .filter(
      ({ author, userContentEdits }) =>
        author &&
        (author.login === owner ||
          (author.__typename === "Bot" &&
            ["github-actions", CODEX_LOGIN].includes(author.login))) &&
        onlyEditedBy(author.login, userContentEdits),
    )
    .map(({ author, body }) => {
      if (author.login === CODEX_LOGIN) return { author: CODEX, body };
      if (author.login !== owner) return { author: ACTIONS, body };
      return { author: body.startsWith(MARK) ? SELF : owner, body };
    });

/**
 * Why Codex should leave a pull request alone, or undefined. It must see everything:
 * only the owner may take a pull request back from "needs-owner", and a flood of
 * comments could hide the owner's answer.
 */
export function doubtAbout({ comments, timelineItems }, owner) {
  if (comments.totalCount !== comments.nodes.length) {
    return "it has too many comments to read";
  }
  const { filteredCount, nodes } = timelineItems;
  const onlyOwner =
    filteredCount === nodes.length &&
    nodes
      .filter(({ label }) => label.name === "needs-owner")
      .every(({ actor }) => actor?.login === owner);
  return onlyOwner ? undefined : "someone else removed the owner's label";
}

/**
 * What to do about one of this program's pull requests now: "wait" for results, "fix"
 * it, "stop" and hand over to the owner, or "nothing". Only the review by the
 * project's reviewer counts: Claude, unless the project chose Codex for everything.
 * On GitHub, Codex's reviews come from its connection there ("codexReviews"), which
 * never sees how it was built.
 */
export function decideCodexFix({
  pull,
  codexReviews = false,
  comments,
  threads = [],
  files,
  doubt,
  pushed,
  rounds,
  checks,
  aiTest,
  usesAiTest,
}) {
  const nothing = (reason) => ({ action: "nothing", reason });
  const wait = (reason) => ({ action: "wait", reason });
  const head = pull.head.sha;
  if (pull.state !== "open") return nothing("it is closed");
  if (pull.draft) return nothing("it is a draft");
  if (pull.labels.some(({ name }) => name === "needs-owner")) {
    return nothing("it is waiting for the owner");
  }
  if (doubt) return nothing(doubt);
  if (!checks) return wait("the checks are not done");
  const review = codexReviews ? undefined : ownReview(comments, head);
  // The other reviews and the AI test only start when the checks have passed.
  if (checks.passed && !(codexReviews ? codexIsDone(comments, head) : review)) {
    return wait("the AI review is not done");
  }
  if (checks.passed && usesAiTest && (!aiTest || aiTest.state === "pending")) {
    return wait("the AI test is not done");
  }

  const reasons = [
    ...ownProblems({ checks, review, aiTest }),
    codexReviews && codexProblem(threads, head),
  ].filter(Boolean);
  if (reasons.length === 0) return nothing("nothing needs a fix");
  const stop = (reason) => ({ action: "stop", reason, reasons });
  // Anyone who can push could otherwise have their code run on the owner's computer.
  if (!pushed.includes(head)) {
    return stop("It has changes that this program did not make.");
  }
  if (changesPackages(files)) {
    return stop("It changes which packages are installed.");
  }
  if (rounds >= MAX_ROUNDS) return stop(`${MAX_ROUNDS} fixes are done.`);
  return {
    action: "fix",
    reason: "it has problems",
    reasons,
    round: rounds + 1,
  };
}

/** What Codex is asked to do. */
export const fixRequestFor = (reasons) =>
  `${reasons.join(" ")} Fix the cause of every problem listed here. If the checks failed, first find out why: read what they printed, if it is below, and run them all if you can.`;

/** The comment before each fix. */
export const formatCodexRound = ({ round, reasons, builder = "Codex" }) =>
  [
    MARK,
    `**Automatic fix ${round} of ${MAX_ROUNDS}.** ${reasons.join(" ")}`,
    `${builder} is working on it on the owner's computer.`,
    "<sub>To stop automatic fixes here, add the `needs-owner` label.</sub>",
  ].join("\n\n");

export const formatCodexStop = ({ reason, reasons, builder = "Codex" }) =>
  [
    MARK,
    `### ${builder} will not fix this by itself`,
    `${reasons.join(" ")} ${reason}`,
    "**Next:** change it by hand, or close this, make the issue clearer, and add the build label again.",
  ].join("\n\n");
