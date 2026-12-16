# pdf-translate

一个用于整理、翻译和精读论文的本地 PDF 文库。可以在文件夹里批量提交待翻译的论文，完成后对照原文和译文。遇到读不懂的段落，划词写下自己的理解，或把一段 AI 问答保存为标注，下次点开高亮接着问。

[快速开始](#快速开始) · [翻译与阅读](#翻译与阅读) · [划词标注](#划词标注) · [实测示例](#实测示例) · [访客阅读](#访客阅读) · [数据与备份](#数据与备份)

![双语阅读器左侧显示英文原文，右侧选中的译文旁出现问 AI 按钮](docs/screenshots/ask-selection.png)

## 快速开始

准备带 Compose 的 Docker，在项目根目录运行以下命令。首次安装时，将 `reader` 换成自己的主人账号名，按提示输入两遍密码。

```sh
docker compose build web
docker compose run --rm --no-deps web python server/server.py --set-login reader
docker compose up -d --wait
```

启动后打开 [本机文库（127.0.0.1:8890）](http://127.0.0.1:8890/)，用刚设置的账号登录。已有账号的文库可直接运行 `docker compose up -d --wait`。首次构建需要下载翻译引擎，首次翻译还可能下载字体和版面模型。日常停用和再次启动可分别运行 `docker compose stop` 和 `docker compose start`。

### 配置模型接口

上传后即可阅读原文和写个人想法。需要翻译或问 AI 时，打开 **接口设置**，选择服务对应的协议，填写 API 地址、模型名称和密钥。点 **保存设置**，再点 **测试已保存配置**。测试会给模型发送一条短消息，并显示连接结果和耗时。

| 接口协议 | 完整端点路径 |
| --- | --- |
| OpenAI Chat Completions | `/v1/chat/completions` |
| OpenAI Responses | `/v1/responses` |
| Anthropic Messages | `/v1/messages` |

基础地址和完整端点均可填写。例如，宿主机上的 DaoApi 若提供 OpenAI Chat Completions，可以填写 `http://127.0.0.1:8899/v1`。Compose 中的后端会将该回环地址映射到宿主机。[接口设置截图](docs/screenshots/settings.png)

## 翻译与阅读

1. **把论文放进文库。** 点击 **上传 PDF**，或拖入多个文件。可以建立嵌套文件夹，按名称搜索、重命名或拖动归档。单份 PDF 上限为 128 MiB。
2. **把待翻译的论文加入队列。** 右键文件卡片，或点卡片右上角的 **…**，选择 **翻译全文**。进入文件夹后也可以点右上角的 **全部翻译**，一次为当前这一层的待翻译文件选择语言。批量操作会跳过已有译本或已在队列里的文件。子文件夹可以分别提交。
3. **在一处查看进度。** 左侧 **翻译中** 汇总各文件夹里正在翻译和排队的论文，自动更新每份的进度百分比。结果生成后可到 **已翻译** 打开。
4. **对照阅读。** 在 **原文**、**译文** 和 **双语 PDF** 之间切换。双语阅读可用 **聚焦正文** 收起页边留白，或用 **完整页面** 查看边注。支持跳页、适应宽度和缩放，下载时可选择对应的 PDF 版本。

桌面端支持用 Ctrl + 滚轮围绕指针缩放，放大后可按住鼠标中键拖动画面。阅读器可以先显示页面预览，再绘制清晰的页面和可选文字。切换版本或回翻近期页面时，可复用当前标签页里已经加载的 PDF 和预览。

翻译和划词依赖 PDF 的文字层。纯扫描件可以先用 OCR 生成文字层，再上传翻译。

### AI 论文精读与多论文对比

- 在阅读器顶部点 **AI 精读**，再点 **生成精读**。报告按研究问题、核心方法、主要创新、实验设计、关键结果和局限展开，另附机制解读、证据评估和值得追问的问题。[查看精读示例](docs/screenshots/paper-reading.png)
- 在文库顶部点 **多论文对比**，按论文名或文件夹搜索，勾选 2 至 4 篇后点 **查看对比**。首次使用时点 **生成对比**。表格按相同维度逐篇列出分析，表后归纳共同点、分歧和适用场景。[查看对比示例](docs/screenshots/paper-comparison.png)

两项功能均读取原始 PDF，无需先翻译。点击生成会将抽取的原文文本发送给已配置的模型，模型服务可能收费。长文会节选，报告标明所用页数。点页码可在新标签页核对原文，图像内的内容需要自行查看。

生成时可以关闭窗口。报告只对文库主人开放，保存在 PostgreSQL，重新打开同一篇论文或选择同一组论文即可读取。重新生成成功后会替换旧报告。删除论文会同时删除涉及这篇论文的精读和对比报告。

### 继续阅读与收藏

在文库首页点 **继续阅读**，可以回到上次打开的论文。左侧 **最近阅读** 按阅读时间排列所有文件夹里的论文。阅读器会按文档记住页码、页内位置、横向平移、缩放、阅读方式和双语版面。卡片上的阅读百分比按上次页码除以总页数计算，翻到最后一页仍可保留 **在读** 状态。

点文档卡片左上角的星标即可收藏或取消收藏。打开 **待读** 文档后会自动转为 **在读**。右键文档或点 **…**，可手动改成 **待读**、**在读** 或 **已读**。重新打开 **已读** 论文会保留该状态。可在左侧按收藏和阅读状态筛选。

![文库中继续阅读、收藏与阅读状态筛选](docs/screenshots/reading-library.png)

## 划词标注

在 PDF 同一页、同一栏内选中文字，可以写自己的想法，也可以让 AI 解释选区。

| 操作 | 在阅读器里怎么做 |
| --- | --- |
| 写自己的理解 | 点 **写想法**，输入内容后点 **保存想法**。以后可在同一条标注中修改想法，也可以切到 **AI 问答**。 |
| 问 AI 并保存 | 点 **问 AI**。按 **Enter** 发送，**Shift+Enter** 换行。回答支持 Markdown 标题、粗体、列表、表格和代码块。点 **保存标注** 留下高亮和完整问答。 |
| 回到一段问答 | 点文中的高亮，或点击顶部 **标注** 打开列表。可以继续追问，或在卡片中删除整条标注。重新翻译后，旧译文上的摘录和问答仍可从列表打开。 |
| 调整或收起窗口 | 拖标题栏移动，拖边框或四角缩放。当前浏览器会记住窗口大小和每条标注的位置，新标注仍在选区旁打开。点窗口外可收起，未保存时会提示保存或放弃。 |

每条标注有独立的问答上下文。对话长了以后，系统会将较早的轮次分批摘要，并保留近期的完整对话给模型参考。已经保存的每轮原话仍可以在标注里查看。

### 标签、筛选和 Markdown 导出

1. 保存想法或 AI 问答后，在阅读器里点 **管理标签**，也可以在 **我的标注** 中点 **编辑标签**。选用已有标签，或输入自定义标签，按回车、中英文逗号添加。每条标注最多 12 个标签，每个最多 32 个字。[查看标签编辑窗口](docs/screenshots/annotation-tags.png)
2. 在文库左侧打开 **我的标注**，选择论文、标签和标注类型。点卡片上的标签可以快速筛选，选 **未分类** 可以找回还没加标签的标注。搜索框会同时匹配论文名、标签、摘录、个人想法和问答。
3. 点 **导出 Markdown** 下载符合条件的所有页。只想带走部分标注时，勾选卡片或点 **全选本页**，再点 **导出选中**。翻页保留勾选，改变筛选条件或搜索词会清空选择。

下载的 `我的标注-年-月-日.md` 按论文分组、按页码排序，包含标签、摘录、个人想法和完整的逐轮问答。用原文库账号登录后，可从文件里的链接回到对应标注。分享文件前请检查其中的个人笔记和问答。

在列表点 **定位标注** 可直接查看高亮，点 **查看想法** 或 **继续追问** 打开对应的窗口。返回列表后会保留本次筛选、搜索和页码。旧译本标注保留原有摘录和对话，避免在新译本上错误定位。

![在我的标注中按论文筛选，查看标签并导出两条笔记](docs/screenshots/annotation-center.png)

## 实测示例

用 `deepseek-flash` 将一份两页的英文光伏笔记译成简体中文。双语 PDF 每页左侧是原文，右侧是对应译文。可以下载英文原件上传到自己的文库，也可以直接查看生成结果。

[英文原件](docs/examples/solar-study/original.pdf) · [中文译本](docs/examples/solar-study/zh-CN.pdf) · [双语对照 PDF](docs/examples/solar-study/bilingual.pdf)

选中包含下面这句话的段落，先问电池什么时候充放电。将回答保存为标注，再次打开并追问傍晚用电的情况。

> The battery charges when supply exceeds demand and discharges when the building needs additional power.

| 阅读进度 | 提问摘录 | 回答要点 |
| --- | --- | --- |
| 第 1 轮 | 用两点概括这块电池何时充电、何时放电。 | 供电超过需求时**充电**，建筑需要额外电力时**放电**。 |
| 重新打开后 | 沿用刚才的例子，如果傍晚建筑用电增加，系统会怎么做？用一句话回答。 | 电池会**放电**，向建筑补充供电。 |

![重新打开划词标注后，左侧保留原文高亮，右侧显示两轮真实问答](docs/screenshots/annotation-followup.png)

实测中重新打开标注后，接口读出的两轮回答与 PostgreSQL 保存的内容逐字一致。[真实模型与数据库测试](server/tests/test_web_annotations_live.py) · [浏览器操作测试](server/tests/annotation_browser.cjs)

## 访客阅读

在登录页点击 **以访客身份浏览** 即可进入只读文库。访客可以浏览和搜索全部论文、翻页和缩放，也可以阅读已生成的译文和双语 PDF。上传、移动、删除、翻译和接口配置由主人操作，个人想法和 AI 问答也只对主人可见。访客阅读时，PDF 会传到访客的浏览器。

## 数据与备份

| 数据 | 默认保存位置 |
| --- | --- |
| 上传的原件、单语译文、双语译文 | Web 容器的 `/data` 文件卷，全新 Compose 安装默认使用 `pdf-translate_library` |
| 登录账号与加盐密码哈希 | 文件卷中的 `/data/login.json`。再次运行 `--set-login` 可重设账号，旧会话随即失效 |
| 文档和文件夹、主人阅读位置与时间、收藏、阅读状态、选区高亮、标注标签、个人想法、完整问答、上下文摘要、模型设置 | PostgreSQL 17，默认数据卷为 `pdf-translate_postgres_data` |
| 访客的阅读位置和最近阅读、问答窗口的大小、每条标注的窗口位置 | 当前浏览器对此文库地址的本地存储。同一浏览器配置下的访客共享访客阅读记录，和主人记录分开 |

Compose 默认只在本机开放 Web 端口。翻译时，待翻译文本会发给配置的模型服务。AI 问答会发送选区摘录和本条问答需要的历史。个人想法保存在文库中，写想法时无需调用模型。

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
