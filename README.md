# pdf-translate

在本机整理和精读论文的 PDF 文库。上传一篇论文，可以翻译全文，并排对照原文和译文。选中一段文字即可写下自己的理解，也可以问 AI。下次点开高亮，既能修改想法，也能继续追问。

[快速开始](#快速开始) · [实测示例](#实测示例) · [划词问答](#划词问答) · [数据保存与迁移](#数据保存与迁移)

![在双语阅读器中选中光伏笔记的文字，选区旁出现“问 AI”按钮](docs/screenshots/ask-selection.png)

## 快速开始

安装带 Compose 的 Docker。首次使用时，在项目根目录构建镜像，将下面的 `reader` 换成自己的账号名，按提示输入两遍密码，再启动文库。已有账号的安装直接运行第三条命令。

```sh
docker compose build web
docker compose run --rm --no-deps web python server/server.py --set-login reader
docker compose up -d --wait
```

1. 在浏览器打开文库并登录。阅读原文和写个人标注可以直接上传 PDF，无需配置模型。[打开本机文库（127.0.0.1:8890）](http://127.0.0.1:8890/)
2. 要翻译或提问，先在 **接口设置** 中选择协议，填写 API 地址、模型名称和密钥。保存后点击 **测试已保存配置**，确认显示 **可访问**。
3. 点击 **上传 PDF** 或把文件拖入文库。打开文档，点击 **翻译全文**，选择源语言和目标语言。完成后切到 **双语 PDF**，在同一页的原文或译文里划选一句话，点击 **问 AI**。

### 访客阅读

在登录页选择 **以访客身份浏览**，无需输入账号或密码。访客可以打开文库中的所有论文，按名称搜索、浏览文件夹、翻页和缩放，也可以切换到已经生成的译文或双语 PDF。只有文库主人能上传、移动或删除文件、发起翻译和配置模型。个人想法、标注和 AI 对话只对主人可见。

访客界面没有下载入口。在线阅读会将 PDF 传给浏览器，能够阅读的人仍可能保存副本。

首次构建需要下载翻译引擎，首次翻译还可能下载字体和版面模型。日常停用和再次启动分别运行 `docker compose stop` 和 `docker compose start`。

## 实测示例

这份两页英文阅读笔记讲的是光伏发电和电池储能。下面三个文件来自同一次翻译，可以直接打开比较。要自己试划词，也可以将英文原件上传到文库。[英文原件](docs/examples/solar-study/original.pdf) · [中文译本](docs/examples/solar-study/zh-CN.pdf) · [双语对照 PDF](docs/examples/solar-study/bilingual.pdf)

本次使用 `deepseek-flash` 将英文译为简体中文。生成的双语 PDF 共 **2 页**，每页左侧是英文，右侧是对应译文。第一页首句 “Solar cells convert sunlight into electricity.” 译为“太阳能电池将阳光转化为电能。”再往下读，储能段落中有这样一句话。

> The battery charges when supply exceeds demand and discharges when the building needs additional power.

选中包含这句话的英文段落，先问充放电条件。把回答保存为标注，重新打开，再问一个傍晚用电的具体例子。

| 阅读进度 | 提问摘录 | 模型回答 |
| --- | --- | --- |
| 第 1 轮 | 用两点概括这块电池何时充电、何时放电。 | **充电**：当电力供应超过需求时。<br>**放电**：当建筑需要额外电力时。 |
| 重新打开后 | 沿用刚才的例子，如果傍晚建筑用电增加，系统会怎么做？用一句话回答。 | 傍晚建筑用电增加、需要额外电力时，电池会**放电**，向建筑补充供电。 |

![保存光伏笔记的划词标注后重新打开，查看原来选中的句子和两轮问答](docs/screenshots/annotation-followup.png)

图中把问答窗口拖到了右侧，左侧高亮的英文段落可以继续对照。关闭后再点高亮，窗口回到同一位置。两轮回答经接口重新读取，与 PostgreSQL 保存的文本逐字一致。仓库中可以查看样例的生成方式，以及独立标注、位置记忆和长对话摘要的测试。[示例原稿与真实模型测试](server/tests/test_web_annotations_live.py) · [浏览器操作测试](server/tests/annotation_browser.cjs)

## 划词问答

| 阅读时想做什么 | 怎么操作 |
| --- | --- |
| 记下自己的理解或疑问 | 选中文字，点击 **写想法**，输入后点 **保存想法**。笔记随选区一起保存，不调用模型。以后点高亮，在 **个人想法** 中编辑；同一条标注也可以切换到 **AI 问答**。 |
| 弄清一句话，再追问一个细节 | 在同一页、同一栏内划词，点 **问 AI**。按 **Enter** 发送，**Shift+Enter** 换行。回答支持 Markdown 标题、粗体、列表、表格和代码块。 |
| 留作笔记，或者看完就走 | 点 **保存标注** 留下高亮和完整问答。未保存时点窗口外，可以选 **保存标注**、**放弃** 或 **继续对话**。已保存的标注点外部即可收起。 |
| 回到上次读到的疑问 | 点原文或译文中的高亮，或从阅读器顶部的 **标注** 列表打开。可继续追问或删除整条标注。重新翻译后，旧译本的摘录和问答仍能从列表打开。 |
| 挪开挡住正文的窗口 | 拖标题栏移动，拖四边或四角调整大小。当前浏览器记住窗口大小，也分别记住每条标注的位置。新划词仍在选区旁打开，屏幕变窄时窗口会收进可见区域。 |

**每条标注有自己的上下文。** 模型会收到所选摘录和本条问答需要的历史。对话变长后，系统保留近期轮次，将更早的内容分批摘要。阅读器里仍可翻看每一轮完整问答。要核对某轮原话，可以问“第 2 轮我是怎么问的？”

## 阅读和整理文库

- **对照版面**　原文、译文、双语 PDF 可随时切换。读正文时用 **聚焦正文** 收起页边留白，要检查边注时切到 **完整页面**。下载的双语 PDF 保留完整页面。
- **读图和细节**　可跳页、适应宽度，或在 25%–800% 之间缩放。桌面端可用 Ctrl + 滚轮围绕指针缩放、中键拖动平移、Shift + 滚轮横向移动。划选文字后可用 Ctrl+C 复制。
- **从文库开始翻译**　右键一份待翻译的 PDF，或点击文件卡片右上角的 **…**，选择 **翻译全文**。进入文件夹后也可以点 **全部翻译**，为当前这一层待翻译的 PDF 一次确认语言并提交。子文件夹可分别提交。左侧 **翻译中** 汇总各文件夹里正在翻译和排队的论文，并自动刷新每份的进度百分比。完成的论文可在 **已翻译** 中找到。
- **整理和查找**　支持多文件上传、嵌套文件夹、按名称搜索、重命名和拖动归档。单份 PDF 上限为 128 MiB。
- **扫描件**　翻译和划词依赖 PDF 的文字层。图片中的字会随原图保留。纯扫描件需要先做 OCR，再上传翻译。

![文库中按课题建立文件夹，可按名称搜索文档，或把 PDF 拖入文件夹](docs/screenshots/library.png)

## 接入模型

设置页接受基础地址或完整端点。按服务实际提供的协议选择即可。

| 接口协议 | 完整端点的路径 |
| --- | --- |
| OpenAI Chat Completions | `/v1/chat/completions` |
| OpenAI Responses | `/v1/responses` |
| Anthropic Messages | `/v1/messages` |

例如，宿主机上的 DaoApi 若提供 OpenAI Chat Completions，可填写 `http://127.0.0.1:8899/v1`、该网关提供的模型名和密钥。使用仓库的 Compose 配置时，后端会把回环地址映射到宿主机。连接测试会向模型发一条短消息，显示网关 HTTP 状态和收完回复花费的时间。[查看接口设置示例](docs/screenshots/settings.png)

## 数据保存与迁移

| 数据 | 默认保存位置 |
| --- | --- |
| 上传的原件、单语译文、双语译文 | Web 容器的 `/data` 文件卷，全新 Compose 安装默认使用 `pdf-translate_library` |
| 登录账号与加盐密码哈希 | 文件卷中的 `/data/login.json`；再次运行 `--set-login` 可重设，旧会话随即失效 |
| 文档和文件夹记录、选区高亮、个人想法、完整问答、上下文摘要、模型设置 | PostgreSQL 17，默认数据卷为 `pdf-translate_postgres_data` |
| 问答窗口的大小、每条标注的窗口位置 | 当前浏览器对此文库地址的本地存储 |

Compose 默认只向本机开放 Web 端口。查看文库和 PDF 需要先选择访客身份或登录主人账号。管理文库、访问标注和使用模型服务需要主人账号。在文库导航中点 **退出登录** 可结束主人会话。翻译时，待翻译的文本会发送给你配置的模型服务。问答时发送所选摘录和本条问答所需的历史。单独写在 **个人想法** 里的内容保存在文库中，不会自动发送给模型。标注随文库备份，主人的下载按钮导出的是所选版本的 PDF。

<details>
<summary>从旧 SQLite 文库升级</summary>

1. 等翻译和问答完成，运行 `docker compose stop web` 停止旧服务。保留旧版 Compose 文件和镜像，并用 `docker compose cp web:/data ./library-before-postgres` 将完整数据卷复制到新的备份目录。备份包含网关密钥和问答。
2. 沿用原 Compose 项目和文件卷，更新代码后按“快速开始”构建镜像、首次设置登录账号并启动。首次启动会读取 `/data/library.sqlite3`，在同一事务中导入设置、文件夹、文档、标注和问答，完成文件引用、外键和逐字段核对后提交。
3. 用下面的命令查看各表导入行数，再到阅读器打开已有译本和标注。旧 SQLite 文件会保留，后续文库写入 PostgreSQL。

```sh
docker compose exec -T db psql -X -U pdf_translate -d pdf_translate -c "SELECT row_counts, imported_at FROM sqlite_import"
```

遇到导入或旧库指纹不一致的提示，可用 `docker compose logs web` 查看原因，再核对所挂载的文件卷。需要回退时，先备份升级后新增的数据，再在独立卷恢复停机时的完整备份，用当时的镜像和 Compose 配置启动。

</details>

<details>
<summary>备份与恢复 PostgreSQL 文库</summary>

等正在进行的任务结束，在新的备份目录中同时保留数据库导出和文件卷。以下命令从项目根目录运行，目标文件和目录名须尚未使用。

```sh
docker compose stop web
docker compose exec -T db pg_dump -U pdf_translate -d pdf_translate -Fc -f /tmp/pdf-translate-backup.dump
docker compose cp db:/tmp/pdf-translate-backup.dump ./library-backup.dump
docker compose cp web:/data ./library-files-backup
docker compose exec -T db rm /tmp/pdf-translate-backup.dump
docker compose start web
```

恢复时，在独立 Compose 项目中启动 `db`，将同次备份的文件目录挂到 `/data`，把导出文件复制进数据库容器。使用 `pg_restore --exit-on-error --single-transaction --no-owner -U pdf_translate -d pdf_translate` 将导出文件恢复到空库，然后启动 Web。

</details>

<details>
<summary>直接用 Python 运行</summary>

准备 Python 3.12 和一个 PostgreSQL 专用数据库，给应用账号建表和读写权限。通过 `PDF2ZH_DATABASE_URL` 指定连接串，也可用 `PGHOST`、`PGPORT`、`PGDATABASE`、`PGUSER` 和 `PGPASSFILE` 配置连接。在项目根目录安装依赖后启动服务。

```sh
python -m pip install -r server/requirements.txt "Flask>=3.1,<4" "pdf2zh_next==2.10.2" "BabelDOC==0.7.1"
python server/server.py --set-login reader
python server/server.py
```

Windows 也可运行 `run-web.cmd`。文件目录默认为 `server/library-data/`，可通过 `PDF2ZH_LIBRARY_DIR` 修改。如翻译引擎位于另一 Python 环境，可通过 `PDF2ZH_ENGINE` 指向其解释器。

</details>

## 许可证与署名

项目许可证及第三方组件的署名和许可说明见仓库文件。[LICENSE](LICENSE) · [NOTICE.md](NOTICE.md)
