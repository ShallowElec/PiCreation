---
name: picreation-continuity
description: Check PiCreation scripts, shot lists or episode notes for continuity problems. Use to trace changes in character knowledge, locations, props and events across scenes or cuts.
---

# Check continuity

Follow the requested thread across the supplied scenes. For a revised passage, check what led to the change and the next scene that depends on it. Keep alternative drafts and branches separate.

For each relevant event, note the source location, story time, evidence and resulting state. Track a prop's holder and condition separately. Check each pickup, transfer and set-down, including what remains at a location when someone returns. For a character, trace when they could learn a fact. A statement establishes what someone said. Look for independent support before treating the claim as true.

Then check playback order. A flashback can show an earlier state. An insert can show a detail from the same moment. A replay from a different viewpoint can disclose new information to the audience without changing what a character knows. If the order is unclear, name the missing time cue.

Separate definite conflicts from questions for the writer. Cite both sides with the supplied episode and scene or shot identifiers and a short excerpt. Explain why the facts cannot coexist. Put conflicting testimony, a possible offscreen change or an uncertain timeline under questions, naming the missing evidence. Omission alone is no error. Leave the choice of which account holds to the writer.

For an evidence-only review, stop at the findings. When suggesting a repair, test the smallest change against the entire affected sequence and discard it if it creates another conflict.

If the evidence is consistent, say what you checked and identify any real gaps. A script review cannot confirm what appears in unexamined footage. Report in the user's language and leave the source untouched unless a revision was requested.

## External agents only

When MCP access is available, call `read_story` with no arguments to list episodes and their scenes. Take the one the writer named or the one marked `open`, or ask which. Then read only the exact episode, scene identity and source range under review. Put continuity findings in a storyboard suggestion's `notes` when asked to propose a repair; do not alter the live script or existing shots. If the returned source changed before submission, read the range again and reassess the evidence.
