# Ralph plan: scope fences

GitHub's dependency graph, issue state and the frontier tool are the source of
truth for what can be worked next. This file carries only the work the loops
must never take.

## Out of scope — never pick

- #53, #54, #55, #60 (branches cut from `upstream/main` for steipete/CodexBar; a loop here branches from this repo's `main` and merges into it).

## Parent closure exceptions

- Parent/spec issues: #130, #131, #132, #155, #162. These close only when all
  their children are done; closing them (with a summary comment) is a valid
  maintenance task once the children are merged, but never "implement" them.
