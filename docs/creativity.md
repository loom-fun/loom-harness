# Keeping the agent's own ideas first

Leads from other people's work (docs/borrowing-ideas.md) are good material, but the Inkling queue showed the risk:
every open item was someone else's idea, and two more leads rode on every trial result. The rules below come from two
literature reviews (run by the Inkling supervisor session, approved by the user); lib/creativity.ts implements them.

## What the evidence supports, and what it does not

- **Pull, not push.** Fixation comes from examples shown *before* ideation (Jansson & Smith 1991; Sio et al. 2015
  meta-analysis; Doshi & Hauser 2024). Results no longer carry leads.
- **Own ideas first, for attribution.** Self-generated first ideas fixate too (Leahy et al. 2020: 0.32 vs 0.24 for
  provided examples), so this is not a quality claim; it gives a baseline to attribute wins against.
- **No provenance quota.** No published system uses one. Search systems keep diversity with novelty filters
  (ShinkaEvolve), islands (FunSearch) or exploration bonuses, and kernel agents choose the next experiment by
  profile-driven expected gain (KernelAgent; KernelBand masks saturated resources). Retrieval and expert hints mostly
  helped kernel and code agents (KernelBench, RAS, Kernel Foundry, Autocomp), so leads stay, ranked. A prior that
  keeps failing should lose weight (piBO decays it to zero).

## The rules

1. **Rank by expected gain.** Every candidate (an untried own idea, recorded with `loom_note` kind idea and a target,
   or an open lead) scores share of GPU time of its hot spot x its gap to the bandwidth roofline x P(success).
   P starts at 0.3; a lead's is scaled by its fit and measured evidence, divided by (1 + its failures here) and
   multiplied by (1 + its wins); an untried own idea gets +0.1 for exploration. A hot spot at `leads.saturatedPct`
   (85%) of its roofline is masked. `loom_lead` with no arguments lists the candidates in this order; after a keep or
   on a streak, a trial result shows the top three.
2. **Own ideas first, until stuck.** A hot spot's leads open after the agent records `leads.ownIdeasFirst` (2) ideas
   for it, or after `leads.stuckAfter` (3) consecutive non-improving trials on it with the compile-report bottleneck
   unchanged. A locked lead shows neither its id nor its title. After `leads.closeAfter` (6) misses the hot spot is
   closed (masked) until a new champion changes the profile.
3. **Diversity guard.** At most `leads.maxLeadStreak` (2) lead trials in a row, then an own idea. A trial whose
   change is `leads.novelty` (95%) similar to a recent unkept trial with the same env is refused (a parameter sweep
   belongs in env knobs).
4. **Attribution.** `loom_try` takes `idea: <note id>` or `lead: <id>`. `loom_status` shows trials and kept rates by
   source.
5. **Pre-registered review.** After `leads.reviewAfter` (20) trials, if leads win at least as often per trial as own
   ideas, a `policy-review` event lets the user relax the remaining gate.

What is left to people: queue items written as goals (a hot spot, its share and bandwidth, a target), and lead cards
that state mechanism and measured effect rather than a recipe.
