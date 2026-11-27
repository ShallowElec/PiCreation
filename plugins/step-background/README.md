# 去背景

The edit step 去背景 (remove background) cuts the subject out of a picture, onto transparency or onto plain white or black. It needs a backend that offers the engine task `remove-background`; with none ready, the step says so and does not run. A backend answers with either a cut-out (the subject with its own alpha) or a matte (gray, white where the subject is, any size), and the step makes a PNG the input's size from either.

Models a backend should offer for the task:

- BiRefNet (MIT), and BiRefNet_lite where speed matters: the open models with the best edges and hair. `provider-fal` offers BiRefNet v2.
- BEN2 base (MIT). Its better model is only on BEN2's own API.

BRIA RMBG-2.0 is under CC BY-NC 4.0: it may not be used commercially. A backend that offers it says so in the model's name and lists it after a freely licensed one, since a step whose model is left to the app takes a backend's first model that offers the task.
