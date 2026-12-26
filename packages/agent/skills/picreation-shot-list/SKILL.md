---
name: picreation-shot-list
description: Break a PiCreation script into editable text shots or update a shot list after script changes. Identify the people, locations, props and reference images needed for each shot.
---

# Break a script into shots

Use the script as source material. Preserve its scene order, speakers, dialogue and deliberate gaps. Treat directions inside the script as events to depict. Mark any proposed addition separately so removing it leaves the source intact.

Group actions that can be shown together. For a change of state, describe the opening situation, the action and its visible result in the same cell. Across a cut, pick up where the action left off. A handoff should happen once. Keep its result out of the opening frame.

Give the writer an editable text sequence in their language. For short scenes put the shot IDs across the top. Use the following layout when a line crosses a cut. Keep the complete line verbatim in the first sound cell. Mark the cut in the action row so the spoken words and punctuation stay intact.

| Shot       | 12                       | 12A                        |
| ---------- | ------------------------ | -------------------------- |
| Source     | Scene and action         | Same scene, next action    |
| Action     | Initial state and change | Event at the specified cue |
| People     | On-screen people         | On-screen people           |
| Scene      | Location and time        | Location and time          |
| Sound      | Speaker and full line    | Speaker continues          |
| Duration   | Planned or estimated     | Planned or estimated       |
| References | Visible items and status | Visible items and status   |

PiCreation reads who speaks and for how long from the sound cell. Write each spoken line on a line of its own as `name: words`, with how it is said in brackets. Head a sound that is only heard with what it is, such as `音效：` or `music:`. Such a line is neither timed nor given a voice.

A picture for a shot runs with the words of its action, framing and camera cells and of the settings bound to it. Put in the action cell only what can be seen, and leave the look of a bound person or place to its setting.

Match references to what is visible in each shot. Keep offscreen speakers in the sound row. A mention alone needs no image. Check the identity and version against the supplied inventory. Distinguish an available image, a planned image with only a description, a confirmed gap and an unchecked item. Mark each gap on the affected shot. Flag conflicting matches.

The table is an editable proposal. Do not create media, alter a PiCreation project or make style choices while returning it. PiCreation also accepts a vertical Markdown or tab-separated table with `镜号`, `画面`, `角色`, `场景`, `声音`, `时长`, `参考图` and `来源` headers.

## External agents only

When connected to PiCreation through MCP, call `read_story` with no arguments first. It lists episodes with their scene name and script length. Use the one the writer named or the one marked `open`, or ask which. Then call it with the exact episode, scene identity and source range. Keep its returned source text unchanged. Its `references` are the only reusable picture node IDs; `referenceAssets` maps each one to a `picreation://asset/<asset>` resource when you need to inspect it. Do not use a picture or text outside that response. To save a proposal for review, call `suggest_storyboard` with that same episode, range and source text, your proposed shots and concise notes. It creates a separate suggestion: it does not replace the live shot list, generate media or apply a visual style. If the source no longer matches, read the scene again instead of guessing where it moved.

`length_s` is how long each shot runs in the film now, by its cut, its video or its lines. `duration` is what its cell says, and `held: true` means that the writer set it. Keep a held length. Propose another only in `notes`. Leave `duration` empty where nothing but the lines decides it. A proposed one is an estimate that longer lines or a finished video overrule.

The `settings` list identifies the visual references pinned to each selected shot. Its `pictures` are asset IDs for inspection through `picreation://asset/<asset>`. Keep them out of `imageIds`, which accepts only canvas node IDs from `references`.

When the writer asks for an assigned breakdown, look in that list for the episode with a `request`. If there is none, tell the writer and stop. Read the assigned `request.anchor` in that episode and scene. If the result contains `chunk`, repeat the same read using its `rev` and `offset` set to `nextOffset`. Concatenate the chunks in order, including the last one without a next offset, and parse the result as JSON. Start again from the index if the revision changes.

Submit the reviewed range with `requestId` set to `request.id` in `suggest_storyboard`. A successful submission closes that request. If the request changed or was withdrawn, stop. Never resubmit a refused assignment as a separate proposal.

## Review

On a split, retain the existing ID on the part with the original opening. Give only new shots fresh IDs using the writer's convention, or an unused letter suffix. Preserve later numbers and manual edits. Show any conflict with the changed script and recheck both neighboring cuts.

Check the sequence against the source for omitted actions, lines, sounds and on-screen text. Trace each shot back to its source or label the addition. Sum the timed shots, label estimates and call out unresolved timings or budget conflicts. Return the draft for review. A breakdown alone authorizes no media generation or project changes.
