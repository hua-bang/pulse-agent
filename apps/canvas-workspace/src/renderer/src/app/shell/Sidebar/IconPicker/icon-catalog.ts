export interface EmojiEntry {
  emoji: string;
  keywords: string;
}

export interface NamedIconEntry {
  id: string;
  label: string;
  keywords: string;
}

export const CURATED_EMOJIS: readonly EmojiEntry[] = [
  { emoji: '🚀', keywords: 'rocket launch project startup 火箭 启动 项目' },
  { emoji: '🧠', keywords: 'brain ai thinking idea 脑 思考 智能' },
  { emoji: '💡', keywords: 'idea bulb light 灵感 想法' },
  { emoji: '🎯', keywords: 'target goal focus 目标 专注' },
  { emoji: '🔥', keywords: 'fire hot active 火 热门' },
  { emoji: '⚡', keywords: 'lightning fast zap 闪电 速度' },
  { emoji: '✨', keywords: 'sparkle magic ai 魔法 闪烁' },
  { emoji: '🛠️', keywords: 'tools build dev 工具 开发' },
  { emoji: '💻', keywords: 'laptop code computer 电脑 代码 开发' },
  { emoji: '📱', keywords: 'phone mobile app 手机 移动' },
  { emoji: '🌐', keywords: 'globe web internet 网页 全球' },
  { emoji: '📦', keywords: 'package box release 打包 发布' },
  { emoji: '🧪', keywords: 'test lab experiment 实验 测试' },
  { emoji: '🔬', keywords: 'research science 研究 调研' },
  { emoji: '📊', keywords: 'chart data analytics 数据 图表' },
  { emoji: '📈', keywords: 'growth trend metrics 增长 趋势' },
  { emoji: '📝', keywords: 'note memo write 笔记 文档' },
  { emoji: '📚', keywords: 'books docs library 书籍 文档 资料' },
  { emoji: '📖', keywords: 'book read study 阅读 学习' },
  { emoji: '🗂️', keywords: 'folder archive files 文件夹 归档' },
  { emoji: '📋', keywords: 'clipboard checklist task 清单 任务' },
  { emoji: '✅', keywords: 'check done complete 完成 检查' },
  { emoji: '🎨', keywords: 'art design palette 设计 美术' },
  { emoji: '🎬', keywords: 'movie film video 电影 视频' },
  { emoji: '🎵', keywords: 'music audio sound 音乐' },
  { emoji: '📷', keywords: 'camera photo image 相机 图片' },
  { emoji: '💬', keywords: 'chat message talk 对话 聊天' },
  { emoji: '🤝', keywords: 'teamwork meeting collab 合作 面试 团队' },
  { emoji: '💼', keywords: 'briefcase work business 工作 商业' },
  { emoji: '🏢', keywords: 'office company enterprise 公司 企业' },
  { emoji: '🏠', keywords: 'home personal house 个人 主页' },
  { emoji: '🌱', keywords: 'seed growth sprout 成长 萌芽' },
  { emoji: '🌿', keywords: 'leaf nature calm 植物 自然' },
  { emoji: '🌊', keywords: 'wave flow ocean 海浪 流畅' },
  { emoji: '🌙', keywords: 'moon night dark 月亮 夜晚' },
  { emoji: '☀️', keywords: 'sun day bright 太阳 白天' },
  { emoji: '⭐', keywords: 'star favorite 星星 收藏' },
  { emoji: '❤️', keywords: 'heart love favorite 爱心 喜欢' },
  { emoji: '🧩', keywords: 'puzzle plugin module 插件 模块' },
  { emoji: '🔒', keywords: 'lock security private 安全 隐私' },
  { emoji: '🔑', keywords: 'key auth access 密钥 权限' },
  { emoji: '🧭', keywords: 'compass roadmap guide 指南 路线' },
  { emoji: '🗺️', keywords: 'map canvas mindmap 地图 画布' },
  { emoji: '🤖', keywords: 'robot agent bot 机器人 智能体' },
  { emoji: '🖥️', keywords: 'desktop server vps 服务器 桌面' },
  { emoji: '☁️', keywords: 'cloud remote sync 云端 同步' },
  { emoji: '📌', keywords: 'pin bookmark 置顶 书签' },
  { emoji: '🏆', keywords: 'trophy award win 奖杯 成就' },
];

export const NAMED_ICONS: readonly NamedIconEntry[] = [
  { id: 'icon:rocket', label: 'Rocket', keywords: 'rocket launch 火箭 启动' },
  { id: 'icon:code', label: 'Code', keywords: 'code dev 代码 开发' },
  { id: 'icon:terminal', label: 'Terminal', keywords: 'terminal shell cli 终端' },
  { id: 'icon:brain', label: 'Brain', keywords: 'brain ai 智能 思考' },
  { id: 'icon:sparkle', label: 'Sparkle', keywords: 'sparkle magic ai 魔法' },
  { id: 'icon:book', label: 'Book', keywords: 'book docs notes 文档 书籍' },
  { id: 'icon:globe', label: 'Globe', keywords: 'globe web 网页 全球' },
  { id: 'icon:briefcase', label: 'Briefcase', keywords: 'work business 工作 项目' },
  { id: 'icon:compass', label: 'Compass', keywords: 'compass roadmap 指南' },
  { id: 'icon:lightning', label: 'Lightning', keywords: 'fast zap 闪电' },
  { id: 'icon:star', label: 'Star', keywords: 'star favorite 收藏 星星' },
  { id: 'icon:heart', label: 'Heart', keywords: 'heart love 喜欢' },
  { id: 'icon:database', label: 'Database', keywords: 'database storage 数据 存储' },
  { id: 'icon:cpu', label: 'CPU', keywords: 'cpu server vps 服务器' },
  { id: 'icon:palette', label: 'Palette', keywords: 'design art 设计' },
  { id: 'icon:chat', label: 'Chat', keywords: 'chat message 对话' },
];
