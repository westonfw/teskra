import type { WebProject } from '@teskra/contracts'

export function gitStatus(project: Partial<Pick<WebProject, 'kind' | 'gitState'>>) {
  if (project.gitState === 'missing')
    return { reason: '执行主机未检测到 Git', action: '查看安装方法' }
  if (project.kind === 'folder')
    return { reason: '当前文件夹尚未初始化 Git', action: '初始化 Git 仓库' }
  if (project.gitState === 'detached')
    return { reason: 'HEAD 已游离，请选择工作分支', action: '创建或切换分支' }
  return { reason: '当前仓库还没有提交', action: '创建首次提交' }
}
