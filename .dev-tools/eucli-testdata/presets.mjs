import { registerPreset } from './engine/registry.mjs'

// 自由叠层封装：预设只声明「主题组合 + 主题缺省值」，
// 不携带任何生成逻辑，具体产物完全由被引用的主题原子负责。
// fresh-empty 已在 engine/registry.mjs 预注册，这里只登记新增两套。

registerPreset({
  name: 'showcase',
  description: '多分组、容器、Web 收藏、桌面网格与壁纸/图标资产的展示态',
  topics: ['collections-showcase'],
})

registerPreset({
  name: 'stress-collections',
  description: '展示态之上叠加按 --scale 线性放缩的大规模 Web 收藏',
  topics: ['collections-showcase', 'bulk-bookmarks'],
})
