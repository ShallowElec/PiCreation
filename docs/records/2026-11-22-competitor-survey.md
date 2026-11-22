---
status: record
date: 2026-11-22
---

# Competitor survey: node canvases for AI image work

Commercial canvases have converged on the same core: typed nodes on an infinite canvas, every run kept as a version, workflows packaged as reusable "apps", and an agent that builds or edits the graph after showing a plan. What none of them offers is local models with per-model controls, which is where PiCreation differs. Proposed decisions that draw on this survey: [ADR-0003](../decisions/0003-models-backends-nodes.md), [ADR-0005](../decisions/0005-one-command-layer.md), [ADR-0007](../decisions/0007-project-document-and-assets.md).

## Method

Official documentation, product blogs and dated third-party reviews read on 2026-11-22, no hands-on use. Products chosen because the team named them (Magnific, formerly Freepik) or because they are the closest canvases or local tools. Facts below are as those sources state them on that date.

## Findings

| Product | What is worth learning |
| --- | --- |
| Magnific Spaces (Freepik renamed itself Magnific on 2026-04-28) | Typed, colour-coded ports that refuse incompatible connections. A search palette on Space or `/`. A List node that feeds many prompts into one generator, and 2 to 10 results per run. The credit cost shown on the Run button before running. Flows: a workflow published as a form, usable as a node in another space, over MCP or the API. A Designer node for layouts, a Camera Angles node. |
| FLORA | Elements: reusable reference sets for a consistent character, product or style. Review Mode: step through or grid a node's results, tag with keys 1 to 7, filter. Bulk parameter editing for several selected nodes. Parameters editable while a run is in progress (applied to the next run). Wiring nodes that are still running. An agent (FAUNA) that acts on the selection and answers `@` mentions in comments. Techniques: workflows run as tools and detachable back into nodes. |
| Figma Weave (formerly Weavy) | Branches from one starting point; the same prompt through several models side by side. Non-generative editing nodes (colour, levels, compositor, painter, crop) that cost nothing to run. Prompt variables; an LLM node to rewrite prompts. Workflows packaged as tools with a simple form. |
| Krea Nodes | Prompt-to-workflow: the agent reads the canvas, shows a plan, builds the graph after approval, validates it (fills parameters, fixes or converts mismatched connections), and shows cost per node. Reruns only what is downstream of an edit. Realtime: the image updates with every brush stroke. Personal undo in multiplayer. |
| Lovart | Chat first: the agent plans, picks models and writes per-model instructions. Skills per task (branding, e-commerce, social). Every edit lands as a new asset; the original stays. Brand kit; PSD and PPTX export. |
| Adobe Firefly Boards | Sample from canvas: describe an image, use it as style or composition reference, extract prompt fragments. Remix several selected images. Auto-arrange in rows, columns or mosaic. Content Credentials on generated images. |
| InvokeAI (open source, local) | A layered canvas: raster layers, inpaint masks, regional guidance, control layers. Per-model capability handling: regions apply only to models that support them, and the layer's properties say when a layer is skipped. It already supports MOSS-Image, placing regions as boxes in a JSON prompt. Linear View: a simple form over a workflow. Node result caching. |
| ComfyUI | Subgraphs and published subgraph blueprints. App Mode: a workflow shown as a form with chosen inputs and outputs. A registry and manager for custom nodes. Paid API nodes that `--offline` turns off. |
| canvas-studio (open source, local) | A provider interface with sync `generate` or async `submit`/`poll`; parameter panels generated from what each model declares. MCP operations executed by the open canvas through the same logic as manual edits, so they appear live and can be undone. |
| Imaginode | Connects a local ComfyUI or AUTOMATIC1111 as zero-cost models; a project that names a missing local model fails with a clear error instead of falling back to a paid model. |
| Draw Things | Fully local generation with optional cloud compute; on-device LoRA training; model import from Hugging Face and Civitai. |

## Patterns across products

- Workflows become tools: a graph published as a form, then usable as a node elsewhere (Magnific Flows, FLORA Techniques, Weave tools, ComfyUI App Mode).
- Generative and non-generative nodes are separate; the second kind is free and instant.
- Agents plan before they build and show cost before they run (Krea, Lovart, FLORA).
- Results are versions, never overwrites (Lovart, Weave branches, FLORA review).
- Local tools that support several models need per-model capability declarations (InvokeAI, canvas-studio).

## Sources

- Magnific: <https://www.magnific.com/ai/docs/spaces-overview>, <https://www.magnific.com/blog/spaces-generate-whole-set-visuals-one-shot/>, <https://imaginode.ai/en/blog/magnific-spaces-review>
- FLORA: <https://docs.flora.ai/editor/canvas>, <https://docs.flora.ai/editor/fauna>, <https://flora.ai/blog/everything-we-launched-in-2026-so-far>
- Figma Weave: <https://www.figma.com/blog/the-tldr-on-figma-weave/>, <https://help.weavy.ai/en/articles/12292386-understanding-nodes>
- Krea: <https://www.krea.ai/blog/ai-workflow-agent>, <https://www.krea.ai/blog/prompt-to-workflow>, <https://www.krea.ai/blog/realtime-edit>, <https://www.krea.ai/blog/multiplayer-nodes>
- Lovart: <https://www.lovart.ai/docs/getting-started/how-lovart-works>, <https://datatimes.jp/en/articles/lovart-design-agent-hands-on>
- Adobe Firefly Boards: <https://helpx.adobe.com/firefly/web/create-mood-boards/firefly-boards/create-mood-boards.html>
- InvokeAI: <https://v7.invoke.ai/users-guide/canvas/introduction/>, <https://invoke.ai/features/workflows/editor-interface/>
- ComfyUI: <https://blog.comfy.org/p/from-workflow-to-app-introducing>, <https://docs.comfy.org/interface/features/subgraph>
- canvas-studio: <https://github.com/Miner-lala/canvas-studio>
- Imaginode: <https://imaginode.ai/en/docs/local-ai>
- Draw Things: <https://drawthings.ai/>, <https://www.promptquorum.com/power-local-llm/draw-things-review>
