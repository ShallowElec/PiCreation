# PiCreation

本地优先的 AI 图像创作工作台。

- **无限画布**：生成、编辑、参考图、遮罩、文字、布局都是画布上的节点。结果可以拖到别的节点上当参考图或遮罩，每次运行的结果都会保留下来。
- **模型可插拔**：首批支持 MOSS 和 Noob2。每个模型能用哪些控制（比如 bbox 布局）都由它自己的插件声明。
- **多种运行方式**：优先用自研的 C++ 推理引擎，需要时可以用 Python/diffusers，也可以接网络 API 做后期改图。
- **内置 Agent**：你在画布上能做的事，Agent 都能替你做；它的每一步都会出现在画布上，并且可以撤销。

项目目前处在设计阶段，还没有可以运行的版本。架构设计见 [docs/explanation/architecture.md](docs/explanation/architecture.md)。

## 参与开发

请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md)。使用编码 Agent 的话，它会自动读取 [AGENTS.md](AGENTS.md)。
