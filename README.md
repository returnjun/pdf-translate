# pdf-translate

pdf-translate 是一个在本机运行的科研 PDF 阅读和翻译工具。可以把论文拖进文库，按课题分文件夹，翻译时查看进度，完成后逐页对照原文和译文。原件和译本一起归档，随时可以重新打开或下载。

![pdf-translate 文库首页，展示按课题整理的文件夹和 PDF 文档](docs/screenshots/library.png)

## 快速开始

安装带 Compose 的 Docker，在项目根目录运行：

```sh
docker compose up -d --build
```

浏览器打开 [本机文库](http://127.0.0.1:8890/)。首次构建需要下载翻译引擎，首次翻译还可能下载字体和版面模型。停止服务用 `docker compose stop`，下次运行 `docker compose start` 即可继续阅读。

1. 打开 **接口设置**，选择协议，填写 API 地址、模型名和密钥，保存后点击 **测试已保存配置**。
2. 上传一份带文字层的 PDF，打开文档后点击 **翻译全文**，选择原文语言和目标语言。可继续浏览其他文档，也可在侧栏 **翻译中** 查看任务。多份文档按提交顺序排队处理。
3. 打开已翻译的文档，切换 **原文**、**译文**、**并排阅读** 或 **双语 PDF**。鼠标滚轮可以连续翻页，工具栏支持缩放、跳页和下载。

## 双语阅读

在 **双语 PDF** 中选择 **聚焦正文**，阅读器会收起两栏的页边留白，让正文占据更多屏幕宽度。需要查看页边标注时，可切换到 **完整页面**。下载的双语 PDF 保留完整页面。

![双语 PDF 阅读器，左栏为英文原文，右栏为同页中文译文](docs/screenshots/reader.png)

翻译引擎读取 PDF 的文字层，尽量保留图表、公式和版面。位图中的文字随原图保留。纯扫描件请先做 OCR，再上传翻译。

## 接入模型

设置页接受协议的基础地址或完整请求地址。连接测试会向指定模型发送一条短消息，显示可访问性、收到完整回复所用的毫秒数、网关 HTTP 状态，以及失败原因。

| 接口协议 | 完整端点示例 |
| --- | --- |
| OpenAI Chat Completions | `/v1/chat/completions` |
| OpenAI Responses | `/v1/responses` |
| Anthropic Messages | `/v1/messages` |

例如，本机 DaoApi 可选 **OpenAI Chat Completions**，地址填 `http://127.0.0.1:8899/v1`，模型填 `deepseek-flash`，密钥使用自己网关签发的业务密钥。按仓库内 Compose 启动时，后端会把这里的回环地址映射到宿主机。服务商和模型需支持所选协议。

![接口设置中的模型配置与实测连接结果，包含协议、可访问性和响应耗时](docs/screenshots/settings.png)

## 文档管理与存储

- **整理文库**　支持嵌套文件夹、搜索、重命名、移动和删除。把 PDF 拖到目标文件夹即可归档，也可以用操作菜单移动。单个 PDF 上传上限为 128 MiB。
- **下载与备份**　原件、单语译文、双语译文均可下载。Docker 全新安装的默认数据卷为 `pdf-translate_library`，挂载到容器的 `/data`，其中包含 PDF、SQLite 数据库和保存在后端的网关密钥。完整备份时先停止服务，再备份实际挂载的数据卷。
- **访问与隐私**　默认仅本机可以打开文库。原件保存在文库中，翻译时会将待翻译文本发送给设置中选定的模型服务。密钥由后端使用，上传仓库时请只提交源码和公开截图。

## 直接使用 Python

使用 Python 3.12，在项目根目录安装依赖并启动：

```sh
python -m pip install -r server/requirements.txt "Flask>=3.1,<4" "pdf2zh_next==2.10.2" "BabelDOC==0.7.1"
python server/server.py
```

Windows 也可以在装好依赖后运行 `run-web.cmd`。本机启动默认将文库保存在 `server/library-data/`。可用 `PDF2ZH_LIBRARY_DIR` 指定数据目录，用 `PDF2ZH_ENGINE` 指定翻译引擎所在的 Python 解释器。

## 许可证

[项目许可证（AGPL-3.0）](LICENSE) · [版权与第三方许可](NOTICE.md)
