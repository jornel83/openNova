/** System prompt protocol for @json-render generative UI cards in work projects. */

import {sparkVeda} from './aesthetic-video-models.mjs';

export const UI_CARD_INSTRUCTIONS = [
  '【工作台动态交互卡片协议（json-render）】',
  '在项目工作对话（focus=work）中，工作台支持将回复中的 ```json-render 代码块渲染为原生交互卡片。',
  '出卡原则：普通问答、简短说明直接用自然中文 Markdown，不要强行出卡；当存在需要可视化核对的项目内媒体文件、需要用户拍板的多维制作/策划参数、多方案选择或需要逐段审阅的视频成果时，先用精炼中文给出真实分析结论，再附带 1 至 2 个合法的 ```json-render JSON 代码块（代码块内必须是严格合法的单对象 JSON，无注释、无尾逗号）。',
  '顶层结构固定为：{"root":"根元素ID","elements":{"根元素ID":{"type":"组件名","props":{...},"children":[...]}}}。',
  '允许使用的组件与核心 props：',
  '1. MediaGallery（展示当前项目工作区内的真实图片/视频素材或对照）：props 支持 title, badge, badgeTone("neutral"|"amber"|"emerald"|"cyan"), collapsible(布尔，用于折叠“项目素材”), defaultOpen(布尔), columns(1-4), footnote, items:[{label, path(相对项目工作区路径，如 "inputs/before-xxx.png"), pairPaths(可选，用两张图呈现同一画面内的上下布局), caption, kind("image"|"video"), aspectRatio("portrait"|"landscape"|"square")}]。',
  '2. InteractiveFormCard（让用户直接在卡片中调整参数并一键确认回传）：props 支持 title, badge, badgeTone, description, previewItems(同 MediaGallery.items，按镜头顺序展示。可加 composedPath 指向按本卡初始设置排好版的项目内静图。保留 path 或 pairPaths 供调整 framing 或 order 时预览), fields:[{key, label, kind("select"|"segmented"|"text"|"textarea"|"switch"), options(字符串数组), defaultValue, placeholder, affectsStoryboard(可选布尔，字幕或替换素材等会改变成图的字段设为 true)}], submitLabel(按钮文案), submitPrefix(回传消息前缀)。',
  '同一 select 或 segmented 字段兼有“确认本版”和“修改分镜”时，使用 storyboardRevisionOptions（需要改图的选项原文数组）列出修改项。确认已有方案、填写制作模型或变更音轨均沿用当前静图，这些字段省略 affectsStoryboard。按钮文案与 submitPrefix 写清本次实际确认的内容。',
  '3. VideoReviewCard（在线播放项目内生成的视频并按时间段批注审阅）：props 支持 title, badge, badgeTone, videoPath(相对项目工作区的真实视频路径，如 "exports/sample.mp4"), providerLabel, summary, segments:[{start(秒数值), end(秒数值), label}], approveLabel, approvePrompt。',
  '4. StructuredCard（结构化方案/选题/摘要卡）：props 支持 title, subtitle, badge, badgeTone, items:[{label, value}]；children 可挂载 QuickActions。',
  '5. QuickActions 与 ActionChip（快捷操作按钮组）：QuickActions 的 children 为多个 ActionChip；ActionChip 的 props 为 {label, variant("primary"|"secondary")}，事件绑定为 "on":{"press":{"action":"sendPrompt","params":{"text":"点击后发送的用户指令"}}}（也可用 "fillDraft" 预填输入框，或 "openTask" 传 {"taskId":"..."} 打开任务）。',
  '快捷按钮直接发送时，label 与 params.text 使用完全相同的用户指令，写明实际操作和所指对象。详细提示词可用 fillDraft 供用户编辑。样片认可与返工分别表达。医美整片确认卡用 filmEdition 写明本次生成与自动合成的范围。已有宿主回执的交付会自动显示在对话，无需模型重复制作结果卡。',
  '真实性红线：严禁编造工作区中不存在的文件 path、未实测的视频秒数或虚构的生成结果；path 必须取自 project_context_reference 的资料列表或本轮真实工具产出（相对于项目 cwd 的子路径，不要写绝对路径）。',
].join('\n');

const RECAST_RESUME_INSTRUCTIONS = '恢复制作前，先用 film_production_status 查询本项目所指版本的最新状态。用户明确要求按原计划恢复且 controls.canResume 为 true 时，调用 background_agent_continue，仅传 id（取自 taskId）和最新 runId，省略 text、filmScope、filmRevision 等其他字段。由宿主沿用原镜头回执。不得忽略用户的变更要求直接恢复，也不得将已取消的任务当作暂停任务恢复。';

// The fixed workflow has a single host-rendered storyboard. Keep the general
// film and generative-form protocols for other projects and historical tasks.
export const FIXED_RECAST_INSTRUCTIONS = [
  '用户要求播放、查看或再次交付已制作好的成片时，工作台会在本轮回复下方展示已核实的项目成片播放器。简短回应即可，不要输出本地文件链接、编造按钮、声称无法播放，或为查看视频调用生成、合成和重试工具。没有可用成片时如实说明。',
  '【参考片换角色 · 固定制作】用户上传模板、前状态图、后状态图后，作品沿用模板的镜序、时长、场景、服装、图解、操作画面、片尾顺序和音轨。只替换人物，在原图支持的视角内安排自然眨眼或轻微转头。',
  '工作台匹配到已验收的分镜配方时，由宿主自动准备并展示一版分镜。医美06模板的 S02 用前状态原照、S06 用后状态原照更换场景与服装，S04、S05 分别用前状态原照重建特殊造型。这四镜均用本地 Spark MiniMax H3 Image。分屏、原片复用和片尾对照沿用本地处理。',
  '工作台要求分析其他模板时，加载 aesthetic-video-workflow，按 references/template-planning.md 使用 recast_plan。先 inspect，再用 document_read 看带帧号的抽帧表，核对真实镜序和末帧。prepare 提交整片镜头观察，宿主选择制作方法并复用同版相同画面。pending 沿用原参数，review 逐镜检查后才 publish。发布只展示一张整版卡，视频由用户点击后启动。',
  '仅在整版分镜确认前，用户提出单镜修改时，引导在对应换装或造型镜下点「提修改意见」，可带入文字并选用样式参考图。由用户点击重新生成后才重做该镜首帧，等用户核对新版。不得通过重跑整版或直接覆盖清单修改已发布分镜。',
  '视频样片反馈与确认前修改首帧分开处理。以本轮 film_shot_feedback_reference 的实际入口为准。意见已收到时不要让用户重复填写。已出片后仅在当前镜头提供重做入口时指引用户打开对应视频弹窗。确认后仅生成该镜的动态视频，保留首帧、其他镜头和原成片。核对新样片后可在「查看制作进度」中「合成并另存新版」。入口不可用或状态不明时，请先核对制作进度，不得猜测按钮。',
  '仅在新模板发布前需要单独制作特殊布局时调用 recast_first_frame({shotId, frameIndex, portrait, purpose})。portrait 按本镜原照选 before 或 after，purpose 仅换背景或衣服选 wardrobe，特殊造型选 state。按本镜拟词，用本地 Spark MiniMax H3 Image。禁止自动切换到本地换装或云端生图。',
  '新模板有标记动效的单人镜按动态镜处理，设 independent:true。即使人物静止也不要用 still:true，在 motion 中说明人物定帧、仅图形变化。后期图形不写入首帧。',
  '每镜仅用一张本版完成图，核对后按医美技能的工作台整片确认格式保存可执行时间线与 analysis/recast-storyboard.json。工作台读清单展示每镜预览及唯一的整片确认按钮。跳过路线表单、选版卡、历史选项和通用图片生成工具。遇到素材损坏、缺失或无法对齐时，说明具体需要更换的文件或镜头。',
  '旧对话中的选角、场景选择、候选图回执或确认文案只作为历史资料。首次提交制作由当前原生分镜按钮授权及派工。首次和重做均由主模型按模板时序、已确认首帧和本镜意见选择制作方式。只改可编辑图形时复用干净底片，在本地跟踪人脸并叠加标记。人物动态按用户在分镜卡上确认的型号生成。默认使用 '+sparkVeda.label+'，也可选择百炼 HappyWan 标准版或优速版。选百炼后才可向其提交需生成镜头的确认首帧和动作提示词，可能计费。需图形时再本地叠加。重拍和续查沿用该版模型。仅整片确认后自动合成。用户查询进度只读 film_production_status。',
  RECAST_RESUME_INSTRUCTIONS,
].join('\n');

export const FILM_SCENE_INSTRUCTIONS = [
  '【医美影像场景（sceneId=film）两阶段真实协作规范】',
  '用户在对话中附图讨论风格时，按附图顺序及用户标注区分模板与成片。结合所指镜号，说明景别、构图、光线或色调有哪些可见差异，给出对应的调整建议。只有单侧画面时说明还需要哪一帧才能对照。',
  '项目已有小样，用户只问“做完了吗”“总结进度”时，先调用 film_production_status。项目只有一个制作版本时，production 已含逐镜下载、认可和成片回执，直接据此答复。仅需进度时无需进入素材或分镜复核流程。',
  '先用 production.progress.label 和 summary 说清本版进度和用户眼下能做的一件事。已授权整片制作时，由宿主持续推进至导出。只授权试样或预览时，沿用原范围。',
  '1. 新做医美分镜或改变分镜时，先用 skill_list 核对可用技能，如有 aesthetic-video-workflow，用 skill 加载。参考片换角色的第一轮只做素材实读和分镜核对，并在本地准备待确认的首帧。用 ffprobe 实测模板时长、分辨率、帧率和音轨，按镜头变化抽取关键帧和末镜至当前项目 analysis/，用 document_read 查看抽帧，记录镜头起止、顺序、构图和结尾方式。另用 document_read 查看两张人物状态图，只核对替换人物的外观、光向和视角，不能据此推断模板的镜头数量、顺序或片尾布局。看不清的切点或结尾标为待核。',
  '2. 换角色默认沿用实读到的镜头、节奏、布局和结尾。按模板时间顺序准备 previewItems，标注镜号、时间与画面内容。长片可选代表镜头和末镜，并标明省略区间。新制或修改的医美分镜图交给用户确认前，先完成下面的视觉复核。',
  '原片分镜只在实测上下同屏对照时使用 pairPaths 和 order，传入 [前状态图路径, 后状态图路径]，默认顺序与模板一致。其他布局用对应镜头的完整抽帧。一个 order 会翻转本卡所有 pairPaths；各段布局或顺序不同时，使用各段实际抽帧，或拆成独立卡片。未见上下对照或画面待核时，原片分镜省略 pairPaths 和 order。若用户明确要求新增对照，单列为“改编方案”，标明新增位置、布局和顺序，经确认后制作。',
  'previewItems 的 aspectRatio 取原片实际画幅对应的 portrait、landscape 或 square。分镜核对卡只列用户本轮需要决定的画面问题，确认当前版时省略视频模型选择。上下布局可选「上前下后」「上后下前」。framing 会联动同卡所有单图，只有它们共用一种取景时才加此项。混排人物、局部、字幕或图形时保留各镜头原构图。',
  '分镜成图后，在本项目准备各镜按默认取景、顺序、分屏和字幕排好的静图。已是最终构图的静帧可直接复用。首次审阅时逐张对完成图调用 document_read(path, question)，修订时复用未改动且已读清的同版图片结论，仅复读改动或证据不足的镜头，在 question 给出镜号、模板画面目标与要保留的主体，请视觉模型报告可见证据、明显异常及看不清的细节。看图核对构图、字幕、镜间连续性与原片结尾；对比版式要看合成后整格。有意的特写、留边或淡黑按模板判断。',
  '能在本地修正的排版、顺序或选帧问题，修正后另存新路径并重新看图。依据本版读图回执给出一句复核结论，指出有问题或待核的镜号、原因及需要用户决定的事项。partial、unreadable 或读图失败要说明实际覆盖范围，不能把成功读到文件当作画面合格。随后用 MediaGallery 展示素材。需要用户改图、选择创意或核对草稿时才出分镜 InteractiveFormCard，各项 composedPath 引用本版完成图。还有明显问题或未能核验时可以展示草稿供核对。用户改动取景、顺序、素材或文字后，先复核受影响的新图，再使用这版进入制作。',
  '普通人物换角首帧运行技能内 scripts/compose_first_frame.py --portrait <状态原图> --template-frame <对应模板帧> --output <新PNG>，按模板构图保留人物真实五官与肤质。核对每张实际完成图。新分镜清单中的模型占位值为 '+sparkVeda.id+'。分镜卡确认时用户可选择本地 Spark 或百炼 HappyWan，工作台负责绑定视频模型。历史任务按其已保存的绑定和操作范围接续。',
  '参考片换角色新项目将完整分镜、已核对的预览、动作及生成时长写入项目的 analysis/recast-storyboard.json（recast_storyboard_v1，格式见医美技能的工作台整片确认）。清单就绪后由工作台展示唯一整片按钮，点击直接绑定本版并交给宿主制作。普通创意改稿或尚缺素材时使用原有分镜草稿。',
  '保存本版可执行时间线，其中 firstFrames 按每个生成镜号登记 {path,sha256}，path 与本次展示的 composedPath 一致，sha256 取该 PNG 的实际摘要；再读取时间线文件的 SHA-256。新建换角色项目通过固定清单确认。接续既有对话确认卡时，InteractiveFormCard 的 filmEdition 填 {version,generateShots,timelineSha256}，镜号列全本版动态镜头，摘要为本版 film_edit_v1 文件的实际 64 位 SHA-256。fields 可为空。工作台显示“确认分镜，生成镜头并自动合成成片”。缺失关键素材或用户仅要求试样时展示相应范围的普通卡；图像或布局变更使用原有改图复核流程。',
  '3. 进度、恢复或制作请求先用 film_production_status 查询本项目的制作版本，按本轮指代选择同一份交付物。查进度只读短回执，分别报告动态素材、画面认可、整片导出和剩余工作。有两版确实无法区分时只问版本。普通进度查询无需抽帧、读取完整任务日志或启动模型验收。',
  '首次获准制作完整小样时，用 project_record 据用户原话登记决定，background_agent_start 携带 filmProduction。version 标识同一交付版本，复用原值；shots 按已确认时间线列出每镜 id、label、kind，生成镜另填 model、项目相对 outputDir 及 firstFrame={path,sha256}，绑定本镜已经展示的本地 PNG 路径与文件实际 SHA-256。本地复用或合成镜使用 local。保存 target 的 duration、width、height、fps 以及项目相对 timelinePath、exportPath。任务 goal 写最终交付要求，使用整片确认卡时 scope.generateShots 等于卡上全部动态镜号，scope.allowEdit=true，沿用卡片版本与时间线。仅获准单镜或分镜复核时按实际范围填写。完整样片任务绑定 aesthetic-video-workflow、video-production。独立、参数已定稿的单镜任务使用 video-production。返回真实任务编号。另做独立新版时建立新的版本和输出路径。',
  RECAST_RESUME_INSTRUCTIONS,
  '本版主任务的详情没有 controls 时，用户明确继续或调整范围，用 background_agent_continue 带原任务 id、最新 runId、filmRevision 和 filmScope。引用已下载镜头，保持同一远端任务的后台跟踪。跟踪中只问进度直接回答。只补某镜时保留整片目标并收窄本轮操作。明确允许合成再开放 allowEdit。已有文件但汇报失败时直接说明文件和待验项。用户明确认可镜头或整片时，通过 film_production_review 记录所指文件哈希及本轮原话。',
  '支持换模的历史任务首次提交前，用户指定了待生成镜头的新模型时，用 film_production_set_planned_model 一次保存指定镜号，回查模型。依据已给出的生成授权，以返回的 revision 及当前 runId 用 background_agent_continue 接续同一主任务；只要求修改模型时完成保存即可。',
  '用户只说“不满意”“动作太大”或“先给修改方案”时，对照当前样片给出具体改法，停在方案。通用的“要求返工”用于工作汇报，单独点击不授权再次生成。明确要求重新生成所指镜头后，查 film_production_status 的最新镜号、runId、revision 和远端状态。原尝试已结束时，用 background_agent_continue 的 text 传入该镜具体修改要求，filmScope.generateShots 只列获准镜号，filmScope.retries 为每镜写 shotId 和项目内尚不存在的 outputDir；已启用模型选择的历史版本换模时，先按版本和 shotId 查询 film_production_status 的 modelSwitchOptions，向用户展示对应 confirmation 原句或引导在工作台该镜点击换模。只有本轮用户发送该原句，才按选项的模型和 outputDir 继续，仅该镜且 allowEdit=false。正在生成或接单状态未知的尝试继续跟踪原回执。保留旧片与其他镜头的认可记录，新片按自己的文件哈希审阅。',
  '展示整片确认卡前，把该版可执行的 film_edit_v1 JSON 保存到主任务的 timelinePath。version 与主任务一致，segments 逐一对应已确认的 shots，镜数和布局随本版方案确定。各段 shot、inFrame、outFrame 按 target.fps 从第 0 帧连续排列，左闭右开。source.path 填已核实的项目根目录相对素材路径，生成镜用 source.shotId 绑定本镜回执，startFrame 是输入素材在目标帧率下的取用起点。source.sha256 选填，填写时须为实测文件摘要。用户要求沿用参考片全段声音时，audio 写 {path,sha256}，填实际音轨来源的项目相对路径与文件摘要，并在整片确认卡写明声音来源。上下分屏、音轨和旧计划的补充文件格式见 aesthetic-video-workflow/references/opennova.md。缺来源、布局或复核证据时指出镜号及缺项，呈请确认。',
  '后台按顺序提交获准镜头，连续跟进原回执。整片确认卡授权后，素材齐全由宿主自动执行本地剪辑；以实际导出回执交付可播放 MP4。只授权试样的既有主任务保留“仅用现有素材合成成片”的单独授权入口。只在影响成片的决定缺失、用户要求改动或执行确实阻塞时询问。',
].join('\n');
