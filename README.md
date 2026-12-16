<div align="center">

<img src="docs/readme/logo.svg" width="96" alt="纸间" />

<h1>纸间 Paperpane</h1>

<p><b>在浏览器里读论文：对照翻译，随手提问。</b></p>

<p>
  <img alt="Chrome" src="https://img.shields.io/badge/Chrome-支持-2f5fd9?logo=googlechrome&logoColor=white" />
  <img alt="Edge" src="https://img.shields.io/badge/Edge-支持-2f5fd9?logo=microsoftedge&logoColor=white" />
  <img alt="Manifest V3" src="https://img.shields.io/badge/Manifest-V3-6b7280" />
  <img alt="本地优先" src="https://img.shields.io/badge/数据-保存在本机-2f8a4e" />
  <a href="LICENSE"><img alt="许可证 AGPL-3.0" src="https://img.shields.io/badge/许可证-AGPL--3.0-6b7280" /></a>
</p>

<p>
  <a href="#功能">功能</a> ·
  <a href="#安装">安装</a> ·
  <a href="#隐私与费用">隐私与费用</a> ·
  <a href="#常见问题">常见问题</a> ·
  <a href="docs/DEVELOPMENT.md">参与开发</a> ·
  <a href="#贡献者">贡献者</a>
</p>

<img src="docs/readme/images/hero.png" width="100%" alt="纸间阅读器：左侧是论文，右侧是逐段对照的中文译文" />

</div>

<br />

<div align="center">
<table>
  <tr>
    <td align="center" valign="top" width="200"><img src="docs/readme/icons/open.svg" width="48" alt="" /><br /><b>一键打开</b><br /><sub>论文网页一键打开<br />自动整理概览</sub></td>
    <td align="center" valign="top" width="200"><img src="docs/readme/icons/translate.svg" width="48" alt="" /><br /><b>对照翻译</b><br /><sub>整篇对照，划选即译<br />大模型或机器翻译</sub></td>
    <td align="center" valign="top" width="200"><img src="docs/readme/icons/explain.svg" width="48" alt="" /><br /><b>解释与提问</b><br /><sub>划选提问<br />回答标明出处</sub></td>
    <td align="center" valign="top" width="200"><img src="docs/readme/icons/library.svg" width="48" alt="" /><br /><b>文献库</b><br /><sub>批注、笔记、文件夹<br />WebDAV 同步</sub></td>
  </tr>
</table>
</div>


## 为什么做纸间

- 浏览器自带的 PDF 阅读器只能看，读到一半想翻译、想查一个概念，就得在好几个窗口之间来回切。
- 网页翻译插件会把排版打乱，公式和图表也跟着被「翻译」。
- 普通阅读器对LLM接入不原生，问 AI 要先复制、再粘贴、再解释上下文，回答也很难对回原文的哪一句。

纸间把这些放进同一个阅读器里：保持阅读体验的同时，围绕模型能力打造翻译、解释、提问和笔记等功能，且与论文丝滑融合。

## 安静的阅读界面

<img src="docs/readme/images/look.png" width="100%" alt="同一页面的浅色与深色外观" />

论文是主角，玻璃材质风格，界面只在需要时出现，支持深浅主题切换。

## 功能

### 1. 一键打开，快速了解论文

在 arXiv、Google Scholar、OpenReview 等论文网站，PDF 链接旁会出现「用纸间打开」。点一下，论文进入阅读器，右侧自动整理概览。

<img src="docs/readme/images/f1-open.gif" width="100%" alt="在 arXiv 页面点击「用纸间打开」，阅读器打开后自动生成概览" />

- **概览**：快速了解一篇论文：一段话的总结、关键词、研究问题、方法、结论和要点，且可以根据需要自行设置调整。
- **不止 arXiv**：支持十几个常见论文网站，网页里的普通 PDF 链接和嵌入的 PDF 也能打开；本地 PDF 可以直接导入。

### 2. 对照翻译

翻译以页为单位进行，译文排在右侧的译文栏，跟着你的阅读位置走。可以只看译文，也可以切到「对照」，一句原文配一句译文。

<img src="docs/readme/images/f2-translate.gif" width="100%" alt="翻译一页，切换到对照模式，再划选一句话翻译" />

- **划选即译**：选中一句话，点「翻译」，结果出现在原文旁边的小窗里。
- **两种引擎**：大模型译得更通顺；传统机器翻译服务更快、更便宜。全文和划选可以分开选择引擎。
- **公式和图表不乱翻译**：公式、图表保持原样，点「查看原文」回到论文。

### 3. 一键解释，划选提问

读不懂的段落，选中后点「解释」；想追问，就点「提问」，选中的文字会作为引用带进对话。

<img src="docs/readme/images/f3-explain.gif" width="100%" alt="选中一段，点击解释，得到带出处的逐句说明" />

<img src="docs/readme/images/f3-ask.gif" width="100%" alt="选中一句话提问，模型结合全文回答" />

- **回答有出处**：句末的小数字指向论文原文，点一下就能对照。
- **结合整篇论文**：模型会先读论文，再回答，不只看你选中的那几行。
- **框选提问**：图表、流程图也能问，框选一块区域即可。
- **每个功能可单独指定模型**：比如提问用推理强的模型，解释用便宜快速的模型。

### 4. 元素自动识别，公式一键复制

纸间在本机识别论文里的公式、表格和图片。鼠标移上去就能复制：公式复制为 LaTeX，表格复制为 Markdown、LaTeX 或 Excel，图片复制为图片。

<img src="docs/readme/images/f4-formula.gif" width="100%" alt="鼠标移到公式上，点击复制，粘贴到笔记里显示为排版好的公式" />

- **识别在本机完成**：版面识别采用本地小模型。
- **公式转写更准**：公式转写调用大模型，公式由支持图片的模型转写成 LaTeX，可以在打开论文时提前转写，复制时立即可用。
- **格式随你**：整块公式的 LaTeX 定界符（`\[ … \]`、`$$ … $$` 或不加）可以在设置里选。

### 5. 批注与笔记

五种颜色的高亮、贴在原文旁的旁注便签，以及每篇论文一份 Markdown 笔记。

<img src="docs/readme/images/annotations.png" width="100%" alt="论文上的彩色高亮和旁注便签，右侧是批注列表" />

- **旁注跟着论文走**：便签贴在原文旁，缩放、翻页、换布局都不会跑位。
- **批注列表**：按颜色和类型筛选，点一条回到原文。
- **笔记支持公式**：所见即所得的 Markdown，粘贴的公式会直接排版。
- **导出**：批注可以导出为 Markdown 或 CSV，也可以连同批注一起打印。

### 6. 文献库与同步

读过的论文都在文献库里，可以按文件夹、标签、星标整理，按标题、作者、摘要搜索。

<img src="docs/readme/images/library.png" width="100%" alt="文献库：文件夹、标签和论文详情" />

- **WebDAV 同步** 支持多台电脑合并文献、批注、笔记和阅读位置。PDF 可按需下载或全部保存在本机，也可以只用云备份。
- **完整备份**：一键导出包含 PDF、书目、批注和笔记的备份包，可以在新的浏览器里恢复。
- **Zotero 往返**：从 Zotero 个人库导入论文和批注，也可以把论文和高亮导出回 Zotero。

## 安装

**从 Release 安装**

1. 下载最新的 [Release](https://github.com/Robbings/Paperpane/releases) 压缩包并解压。
2. 在地址栏打开 `chrome://extensions`（Edge 为 `edge://extensions`）。
3. 打开右上角的「开发者模式」。
4. 点击「加载已解压的扩展程序」，选择解压后的文件夹。

**应用商店**：Chrome 应用商店和 Edge 加载项正在准备中。

第一次打开纸间时会有一段简短的配置引导，带你添加模型和翻译服务。

## 隐私与费用

- 详见 [Paperpane 隐私政策](docs/PRIVACY.md)。
- **数据保存在本机**：论文、批注、笔记和设置都保存在浏览器里，不经过纸间的服务器（纸间没有服务器）。
- **模型密钥默认保存在本机**。模型和翻译服务配置可选加密或明文同步。留空并选择「明文上传」会把 API 密钥一同明文保存到 WebDAV。普通备份不包含这些密钥。
- **内容按功能发送给所选服务**：概览、翻译、解释、提问和转写会向你选择的服务发送相关内容。启用自动处理时，打开论文即可触发。
- **扩展本身不收费**：模型和翻译服务按你自己的账号计费。谷歌翻译免费版不需要密钥。

## 支持的服务

**模型**：OpenAI、Claude、Gemini、Grok、通义千问、DeepSeek、Kimi、智谱 GLM、MiniMax、豆包、阶跃星辰、Mistral、OpenRouter、硅基流动、Groq，以及任何 OpenAI 兼容的服务。

**翻译服务**：谷歌翻译（免费）、Google Cloud 翻译、微软翻译、DeepL、百度翻译、腾讯翻译、阿里翻译、有道翻译、火山翻译。

<details>
<summary><b>支持「用纸间打开」的论文网站</b></summary>

<br />

arXiv、Google Scholar、Semantic Scholar、OpenReview、ACL Anthology、CVF Open Access、NeurIPS Proceedings、PMLR、Hugging Face Papers、bioRxiv、medRxiv、HAL、PubMed Central、Zenodo、Frontiers、PLOS。

此外，任何网页里的 PDF 链接和嵌入的 PDF 都会出现打开按钮；浏览器直接打开的 PDF 页面也可以从工具栏图标打开。

</details>

## 常见问题

<details>
<summary><b>没有 API 密钥能用吗？</b></summary>

<br />

可以。阅读、高亮、旁注、笔记、文献库、元素识别和谷歌免费翻译都不需要密钥。概览、解释、提问、大模型翻译和公式转写需要配置一个模型。

</details>

<details>
<summary><b>本地的 PDF 怎么打开？</b></summary>

<br />

点击浏览器工具栏里的纸间图标，选择「打开文件」；或者在文献库里点「导入」。

</details>

<details>
<summary><b>换了电脑，数据怎么带过去？</b></summary>

<br />

在两台电脑的「设置 → 同步与备份」里连接同一个 WebDAV 目录，选择「开启同步」。新连接默认按需下载 PDF，需要离线阅读可选「全部」。模型配置可跳过、设置密码加密同步，或留空并选择明文上传。明文文件包含 API 密钥。选择「仅连接」后可手动同步或使用云备份。换机前也可以导出完整备份，在新电脑上恢复。

</details>

<details>
<summary><b>和 Zotero 是什么关系？</b></summary>

<br />

纸间可以单独使用，也可以和 Zotero 配合：填写 Zotero API Key 后，能从 Zotero 个人库导入论文和批注，也能把纸间里的论文和高亮导出回 Zotero。

</details>

<details>
<summary><b>支持哪些浏览器？</b></summary>

<br />

Chrome 和 Edge 的最新版本。其他基于 Chromium 的浏览器通常也能使用，但没有专门测试。

</details>

## 路线图

- 上架 Chrome 应用商店和 Edge 加载项
- 英文界面和英文 README
- 适配更多论文网站

欢迎在 [Issues](https://github.com/Robbings/Paperpane/issues) 里告诉我们你需要什么。

## 参与开发

```bash
pnpm install --frozen-lockfile
pnpm dev
pnpm build
```

开发环境、目录结构和测试方式见 [开发说明](docs/DEVELOPMENT.md)。

## 贡献者

感谢每一位参与纸间开发的朋友。点击头像访问个人主页，或[查看贡献记录](https://github.com/Robbings/Paperpane/graphs/contributors)。

<!-- contributors:start -->
<table>
  <tr>
    <td align="center" width="120"><a href="https://github.com/hayantenlic"><img src="https://avatars.githubusercontent.com/u/258928749?s=128" width="64" height="64" alt="" /><br />hayantenlic</a></td>
    <td align="center" width="120"><a href="https://github.com/Robbings"><img src="https://avatars.githubusercontent.com/u/88301764?s=128" width="64" height="64" alt="" /><br />Robbings</a></td>
    <td align="center" width="120"><a href="https://github.com/ShunyangLiu"><img src="https://avatars.githubusercontent.com/u/128562601?s=128" width="64" height="64" alt="" /><br />ShunyangLiu</a></td>
    <td align="center" width="120"><a href="https://github.com/umuworld"><img src="https://avatars.githubusercontent.com/u/196526284?s=128" width="64" height="64" alt="" /><br />umuworld</a></td>
    <td align="center" width="120"><a href="https://github.com/whalefal1"><img src="https://avatars.githubusercontent.com/u/123608953?s=128" width="64" height="64" alt="" /><br />whalefal1</a></td>
  </tr>
</table>
<!-- contributors:end -->

## 致谢与许可

纸间使用了 [PDF.js](https://github.com/mozilla/pdf.js)、[WXT](https://wxt.dev)、[React](https://react.dev)、[Vditor](https://github.com/Vanessa219/vditor)、[ONNX Runtime Web](https://github.com/microsoft/onnxruntime)、[PP-PicoDet 版面模型](https://huggingface.co/PaddlePaddle/PicoDet-S_layout_17cls)、[models.dev](https://models.dev) 和 [Lobe Icons](https://github.com/lobehub/lobe-icons)，各自的许可证见 `public/licenses/`。

截图中的论文为 Rafailov 等人的 [Direct Preference Optimization](https://arxiv.org/abs/2305.18290)，采用 CC BY 4.0 许可。

纸间采用 [GNU AGPL v3.0](LICENSE) 许可证：可以自由使用、修改，也可以用于商业用途；但分发修改后的版本，或者以网络服务的形式提供给他人使用时，必须以同样的许可证公开完整源代码。
