/** The words and destinations shared by settings search and the catalogue. The page binds its own controls to these rows. */
import type { AgentPreferences, AnimationId, Preferences } from './api'
import type { Scope } from './auth'
import type { SettingRow } from './catalogue'
import type { NetSettings } from './models'

interface Row extends SettingRow {
  section: string
  scope?: Scope
}

const preference = (key: keyof Preferences) => ({ action: 'savePreferences', fields: [key] })
const agent = (...keys: (keyof AgentPreferences)[]) => ({ action: 'savePreferences', fields: keys.map((k) => `agent.${k}`) })
const net = (...fields: (keyof NetSettings)[]) => ({ action: 'saveNetSettings', fields })

const ANIMATIONS: [AnimationId, string, string][] = [
  ['glide', '镜头移动', '缩放、定位以及打开或收起图片时，镜头平滑过渡。'],
  ['coast', '平移惯性', '拖动画布并松开后，画布沿原速度继续滑行一段距离。'],
  ['flight', '细节层抽出', '在 3D 视图中，细节层从堆叠中抽出与放回。'],
  ['develop', '画面显影', '新图片从星点噪声中逐渐显现。'],
  ['unfold', '面板展开', '导出与询问面板、小派的对话和小地图从原位展开与收起。'],
  ['place', '页面切换', '打开页面时画布滑开、页面从右侧滑入；切换分区时上下滑动。'],
  ['sparkle', '星光粒子', '界面元素移动时留下的细微光点。'],
]

export const ANIMATION_IDS = ANIMATIONS.map(([id]) => id)

const animations = Object.fromEntries(
  ANIMATIONS.map(([id, label, note]): [string, Row] => [
    `still.${id}`,
    {
      section: 'motion',
      label,
      note,
      synonyms: ['动画', '动效', 'animation'],
      change: { action: 'savePreferences', fields: [`still.${id}`] },
    },
  ]),
) as Record<`still.${AnimationId}`, Row>

export const SETTING_ROWS = {
  updateChannel: {
    section: 'general',
    label: '更新通道',
    note: '预览版每晚由最新代码生成，可提前获得新功能，但可能不稳定。',
    synonyms: ['版本', '预览版', '稳定版', 'nightly'],
    change: preference('updateChannel'),
  },
  autoUpdate: {
    section: 'general',
    label: '自动检查更新',
    note: '启动时及每隔数小时检查一次。',
    synonyms: ['更新', '升级'],
    change: preference('autoUpdate'),
  },
  remoteMachines: {
    section: 'general',
    label: '远程机器',
    note: '用自有或租用的 Linux 机器的显卡生成，在「引擎与平台」中添加。',
    synonyms: ['远程', 'SSH', '服务器', '租用', 'GPU'],
    change: preference('remoteMachines'),
  },
  projects: {
    section: 'general',
    label: '项目位置',
    note: '新项目放在这里，更改后可以把已有项目移过来。',
    synonyms: ['数据', '数据位置', '文件夹', '存储', '路径', '保存位置', '磁盘', 'project folder'],
    change: { action: 'moveProjects' },
  },
  modelsFolder: {
    section: 'general',
    label: '模型位置',
    note: '应用下载的模型放在这里，已下载的留在原处。',
    synonyms: ['数据', '数据位置', '文件夹', '存储', '下载', '路径', '磁盘', 'model folder'],
    change: { action: 'setDownloadFolder' },
  },
  wheel: {
    section: 'canvas',
    label: '鼠标滚轮行为',
    note: '触控板始终以双指滑动平移、双指捏合缩放；按住右键拖动始终平移画布。',
    synonyms: ['滚轮', '缩放', '平移', '鼠标', '触控板', 'mouse wheel', 'scroll', 'pan', 'zoom'],
    change: preference('wheel'),
  },
  minimap: {
    section: 'canvas',
    label: '小地图',
    note: '右下角的画布缩略图，可拖动平移、点击定位。选「自动」时，内容超出窗口才展开。',
    synonyms: ['缩略图', '导航'],
    change: preference('minimap'),
  },
  depthView: {
    section: 'canvas',
    label: '3D 视图',
    note: '历史结果在图片后方层叠排开；关闭后在图片上方排成一行。',
    synonyms: ['三维', '细节层', '聚焦', '卡片'],
    change: preference('depthView'),
  },
  sky: {
    section: 'motion',
    label: '画布背景',
    note: '选择纯色、图片或星空。图片只保存在当前设备，不随项目分享。',
    synonyms: ['外观', '背景', '星空', '星星', '壁纸', '图片', '颜色', '亮度', 'appearance', 'canvas background', 'wallpaper'],
    change: { action: 'shell.saveDeviceBackground' },
  },
  motion: {
    section: 'motion',
    label: '动画速度',
    note: '选「跟随系统」时，若系统要求减少动态效果，则关闭全部动画。',
    synonyms: ['外观', '动画', '减少动态效果', '速度', 'appearance', 'animation speed', 'reduce motion'],
    change: preference('motion'),
  },
  ...animations,
  model: {
    section: 'new',
    label: '模型',
    note: '新图片使用的生成模型。',
    synonyms: ['默认模型', 'default model', 'default image model'],
    change: { action: 'saveSettings', fields: ['model'] },
  },
  runsOn: {
    section: 'new',
    label: '运行于',
    note: '默认模型在哪里运行，和画布上「运行于」的选择相同。',
    synonyms: ['运行位置', '平台', '引擎', '默认引擎', 'runs on', 'runsOn', 'backend', 'default engine', 'default model backend'],
    change: { action: 'runOn' },
  },
  tier: {
    section: 'new',
    label: '质量',
    note: '质量越高，画面越精细，耗时也越长。',
    synonyms: ['画质', '档位', 'quality'],
    change: { action: 'saveSettings', fields: ['tier'] },
  },
  size: {
    section: 'new',
    label: '图片尺寸',
    note: '宽 × 高，单位为像素。',
    synonyms: ['默认尺寸', '出图尺寸', '分辨率', '宽', '高', '比例', 'default image size', 'resolution'],
    change: { action: 'saveSettings', fields: ['width', 'height'] },
  },
  count: {
    section: 'new',
    label: '数量',
    note: '每次生成的图片数量。',
    synonyms: ['张数', '数量', '批量', 'batch size'],
    change: { action: 'saveSettings', fields: ['count'] },
  },
  proxy: {
    section: 'network',
    label: '代理服务器',
    note: '所有下载与联网请求经此代理，支持 HTTP 与 HTTPS 代理；留空则直接连接。',
    synonyms: ['代理', 'proxy', 'HTTP'],
    change: net('proxy'),
  },
  bandwidth: {
    section: 'network',
    label: '带宽限制',
    note: '所有下载共用的最高速度。',
    synonyms: ['限速', '速度', '下载', 'download speed'],
    change: net('bandwidth'),
  },
  parallel: { section: 'network', label: '同时下载', note: '同时进行的下载任务数。', synonyms: ['并发', '下载'], change: net('parallel') },
  mirrors: {
    section: 'network',
    label: '下载源',
    synonyms: ['镜像', '镜像站', '来源', 'download source'],
    change: net('mirrors', 'picks'),
  },
  agentProvider: {
    section: 'agent',
    label: '提供商',
    note: '选自动时，使用第一个已登录的提供商。',
    synonyms: ['小派', 'Agent', '登录'],
    change: agent('provider', 'model'),
  },
  agentModel: {
    section: 'agent',
    label: '模型',
    synonyms: ['小派', 'Agent', '对话模型', 'chat model'],
    change: agent('model', 'provider'),
  },
  effort: {
    section: 'agent',
    label: '思考强度',
    note: '强度越高，回答越周全，耗时和花费也越多。',
    synonyms: ['小派', 'Agent', '推理', 'reasoning'],
    change: agent('effort'),
  },
  agentMode: {
    section: 'agent',
    label: '小派的模式',
    synonyms: ['小派', 'Agent', '权限', '全部审核', '自动', '全部放行', '审核模式', 'approval mode'],
    change: preference('agentMode'),
  },
  agentSpeaks: {
    section: 'agent',
    label: '小派主动提醒',
    note: '关着对话时，做完、同一张图连着两次没做成或预算快用完，会说一句。等你决定的事不受影响。',
    synonyms: ['小派', 'Agent', '通知', '提示', 'notifications'],
    change: preference('agentSpeaks'),
  },
  newAgentMode: {
    section: 'external-agents',
    label: '新接入的 Agent',
    synonyms: ['模式', '权限', '全部审核', '自动', '默认模式', 'default agent mode'],
    change: preference('newAgentMode'),
  },
  turnCap: {
    section: 'external-agents',
    label: '每个任务最多',
    note: '同意一次花费后，这个任务还能花这么多，超出再问；小派的模型花费到这么多就停下。「全部放行」不受限制。',
    synonyms: ['小派', 'Agent', '花费', '预算', '美元', '每轮花费上限', 'spend limit', 'task cap'],
    change: agent('turnCap'),
  },
  agentTokenNew: {
    section: 'external-agents',
    label: '新建访问令牌',
    note: '每个 Agent 客户端用一个访问令牌，便于分别撤销。',
    synonyms: ['MCP', 'Cursor', 'token'],
    change: { action: 'tokens.create' },
  },
  agentTokens: {
    section: 'external-agents',
    label: '已发出的令牌',
    note: '外部 Agent 的访问令牌和模式，可以随时更改或撤销。',
    synonyms: ['访问令牌', '撤销', 'MCP', 'token', '模式', '全部放行'],
    change: { action: 'devices' },
  },
  logs: {
    section: 'engine',
    label: '日志',
    note: 'PiCreation、各引擎和插件的运行记录与错误，可按来源筛选。',
    synonyms: ['错误', '报错', '出错', '排查', 'log', '引擎日志'],
    change: { action: 'logs' },
    scope: 'admin',
  },
  gpuRate: {
    section: 'server',
    label: '显卡费率',
    note: '成员每使用 1 小时显卡的费用，计入其预算；留空则免费。',
    synonyms: ['费用', '价格', 'GPU', '计费', '收费'],
    change: { action: 'setGpuRate' },
  },
  downloadsAnyone: {
    section: 'server',
    label: '免批准下载',
    note: '关闭时，成员下载模型要等你批准。',
    synonyms: ['下载', '批准', '审批', '模型'],
    change: { action: 'downloadsAnyone' },
  },
  carriedAnyone: {
    section: 'server',
    label: '免批准工作流',
    note: '关闭时，成员拖入的工作流要等你批准才能生成。',
    synonyms: ['工作流', 'ComfyUI', '拖入', '批准', '审批'],
    change: { action: 'carriedAnyone' },
  },
  idleProjects: {
    section: 'server',
    label: '空闲停止项目',
    note: '项目空闲超过此时长即停止，下次打开时重新启动。',
    synonyms: ['空闲', '无人使用', '分钟', '内存'],
    change: { action: 'server.saveSettings' },
  },
} satisfies Record<string, Row>

/** Preferences changed elsewhere, without a row on the settings page. */
export const OTHER_SETTINGS = {
  defaultSky: {
    label: '默认星空背景',
    note: '在没有设置过画布背景的设备上，下次打开时生效。不替换本机已保存的背景。',
    synonyms: ['外观', '画布背景', 'appearance', 'canvas background', 'sky', 'starry sky', 'new device background'],
    change: preference('sky'),
  },
  budget: { label: '项目预算', synonyms: ['花费上限', 'project budget'], change: preference('budget') },
  taskModels: { label: '付费工具确认', synonyms: ['工具额度', 'paid tasks'], change: preference('taskModels') },
  keys: { label: '快捷键', synonyms: ['按键', '键盘', 'keyboard shortcuts'], change: preference('keys') },
  aiMark: { label: 'AI 标识', synonyms: ['AI 生成', 'watermark'], change: preference('aiMark') },
} satisfies Record<string, SettingRow>
