# Overseer state: <project>

Keep this file current; it is what survives compaction. A Claude Code SessionStart hook (source compact or resume)
prints it back into context (`loom-pi overseer install-hooks DIR`). Short lines, newest first in each section, dates on
everything. Move finished items out instead of letting the file grow: aim for under 150 lines.

## User rules (standing instructions, with the date given)
- YYYY-MM-DD: ...

## Goals
- What the project is trying to reach (metric, target, deadline), and what "done" means.

## Lanes
| lane | workspace | working on | box/GPU | last verdict | next |
|---|---|---|---|---|---|
| ... | ... | ... | ... | ... | ... |

## Decisions (made, with why)
- YYYY-MM-DD: ...

## Open questions and pending approvals (who is waiting, on what)
- ...

## Merge and release state
- Champion, last release, what is staged, what is waiting on a gate.

## Machines and leases
- Which machines the project uses, and any priority between lanes.

## Next checks (one-off deadlines only; the watcher is the only recurring trigger)
- YYYY-MM-DD HH:MM: ...
