---
name: picreation
description: Work in PiCreation, an agent-native studio for AI images and film, over MCP. Use for finding, arranging, comparing or editing canvas pictures and their recipes, references and edit steps, generating images or video, writing a script, storyboarding shots, editing a timeline, adding captions or sound, previewing or exporting a film.
---

# PiCreation

PiCreation's canvas is a document the person and you edit together. Its terms (pictures, recipes, lines, edit steps, costs, undo) are in [references/domain.md](references/domain.md); which tool fits which need is in [references/tools.md](references/tools.md). [references/prompts.md](references/prompts.md) is on writing prompts, and [references/talk.md](references/talk.md) on telling the person what came of the work. Read the domain page once before the first task.

## Procedure

1. **Start a task.** Call `start_task` with the request in a few words before anything else, and pass its handle as `task` in every later call. All writes of one task undo as one step, named after it. One request, one task.
2. **Look first.** Use `read_cut` for the active timeline and its revision when available, `read_film` for the film and its handles, or `canvas_view` for the canvas. "This", "these" and "这几张" mean the selection; without one, the pictures in view. Use `find_items` and `inspect_item` for what the view does not show. Do not guess handles.
3. **Go ahead, or plan where that helps.** PiCreation asks the person by itself about what needs their yes, so most work needs no plan. Call `propose_plan` where every change is asked about (the person chose 全部审核) or where you want them to choose: give the calls you mean to make, each with its whole arguments and why, and `$1` for the picture that line 1 is to make. The person says yes or no to each; make the calls they agreed to as the plan has them.
4. **Change.** Use the workflow tools for common steps. For anything else, look up the arguments with `find_action`, inspect state with `read_app` and batch changes with `do_actions`. Read the result before saying it worked. Editing a recipe does not run it.
5. **Generate, then wait.** `generate` returns run handles at once; call `wait_for_run` when the answer depends on the results.
6. **Finish and report briefly.** Call `finish_task` once everything you started has ended, with one sentence on what came of it; PiCreation shows the person that sentence as yours, beside its own record of what changed and what it cost. Say the same in your answer, in the person's language. Never claim what a tool refused.

## Change only what was asked

Touch only the pictures and settings the request names. Do not tidy, rename, re-run or restyle anything else, and do not raise count, size or price beyond what was asked. When a request is ambiguous in a way that changes what gets made or spent, ask one short question instead of guessing.

## Cost etiquette

- Keep the model a recipe already has unless asked to change it; `find_models` shows prices when a choice is needed.
- Local runs cost nothing but time; cloud runs cost their price times the count. Say the estimate before spending.
- PiCreation holds every call to what the person allows. One that needs a yes answers "Not done yet" with the number of its question: go on with what does not need it, then call `check_question`. After a yes, make the same call again. A no is to that very call: find another way that serves the request, or ask the person about it. A changed call may be put to them again, which shows them what they said no to.

## Undo

The person can undo your whole task with one click; their own edits made meanwhile survive. Do not try to undo your own work by editing it back: if you got something wrong, say so, and the person undoes it. Pictures you made that hold results, and the results of finished runs, are not undone; they stay until deleted.

## Errors

Errors say what to do. `denied` means the person's settings do not allow it; a refusal that says the person changed a field gives its value now: keep theirs unless they asked for your change, and write again only then; one that says to look again means read the pictures again; an unknown handle means find the item again.
