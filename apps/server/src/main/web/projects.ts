import { createHash } from 'node:crypto'
import { lstatSync, realpathSync, readFileSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type {
  WebApi,
  WebProject,
  WebProjectCandidate,
  WebProjectTree,
  Workspace,
} from '@teskra/contracts'
import { createWebProjectRepository } from '@teskra/runtime/db/repositories/web-project-repository'
import type { TeskraPaths } from '@teskra/runtime/paths'
import type { createNativeController } from '../native/controller'
import type { RuntimeServices } from '@teskra/runtime/runtime/compose'
import type { TeskraRuntime } from '@teskra/runtime/runtime/facade'
import { hostWorkspaceRef } from '@teskra/runtime/workspace/runtime'
import { requireWeb, unwrap, WebFault } from './common'
import { createProjectFiles, inspectSelectedGit } from './project-files'
import { createProjectGrants } from './project-grants'

type Entry = { workspace: Workspace; project: WebProject; identity: string }
const changed = '项目目录或信任状态已变化，请在主机核对后重新添加。'

// Pin both the directory and Git metadata. The synchronous check also runs in
// the final admission step, after asynchronous discovery and before a DB write.
function identity(path: string, kind?: WebProjectCandidate['kind']) {
  try {
    const directory = lstatSync(path, { bigint: true })
    if (
      !directory.isDirectory() ||
      !directory.ino ||
      relative(path, realpathSync.native(path)) !== ''
    )
      return
    const key = [path, String(directory.dev), String(directory.ino), String(directory.birthtimeNs)]
    if (kind) {
      const git = lstatSync(join(path, '.git'), { bigint: true, throwIfNoEntry: false })
      if (kind === 'git') {
        if (!git || !(git.isDirectory() || git.isFile())) return
        if (git.isFile()) {
          if (git.size > 8192n) return
          key.push(
            createHash('sha256')
              .update(readFileSync(join(path, '.git')))
              .digest('hex'),
          )
        } else if (lstatSync(join(path, '.git', 'commondir'), { throwIfNoEntry: false })) return
        key.push(String(git.dev), String(git.ino), String(git.birthtimeNs))
      } else if (git) return
    }
    return JSON.stringify(key)
  } catch {
    return
  }
}
function inside(root: string, path: string) {
  const rel = relative(root, path)
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
}

export async function createWebProjects(
  runtime: TeskraRuntime,
  services: RuntimeServices,
  options: {
    workspaces: string[]
    projectRoots?: string[]
    trust: boolean
    paths: TeskraPaths
    localManagement: boolean
  },
) {
  const repo = createWebProjectRepository(services.db)
  const workspaces = services.repositories.workspaces
  const ref = hostWorkspaceRef()
  const roots: Workspace[] = []
  const entries = new Map<string, Entry>()
  const selected = new Set<string>()
  for (const path of options.workspaces) selected.add(await realpath(resolve(path)))
  const explicitRoots = options.projectRoots ?? []
  const access = await createProjectGrants({
    paths: options.paths,
    local: options.localManagement,
    scope: [...selected, ...explicitRoots],
    identity,
  })
  // Remembering a browsing grant must neither hide other registered projects
  // on normal startup nor widen a deliberately scoped launch.
  for (const path of explicitRoots) await access.allow(path)
  const grants = access.roots
  const files = createProjectFiles(services, grants, access.valid)
  const scoped = !!selected.size || !!explicitRoots.length
  const local = (w: Workspace) =>
    w.runtime.kind === ref.kind &&
    (!process.env['WSL_DISTRO_NAME'] || w.runtime.distro === ref.distro)

  function valid(w: Workspace) {
    const record = entries.get(w.id)
    return (
      !!record &&
      local(w) &&
      w.trustLevel === 'trusted' &&
      record.workspace.path === w.path &&
      w.gitRoot === (record.project.kind === 'git' ? w.path : undefined) &&
      identity(w.path, record.project.kind) === record.identity
    )
  }
  function publish(entry: Entry) {
    const { workspace, project } = entry
    entries.set(workspace.id, entry)
    const index = roots.findIndex((w) => w.id === workspace.id)
    const visible = !project.hidden && !project.unavailable
    if (index >= 0) roots.splice(index, 1, ...(visible ? [workspace] : []))
    else if (visible) roots.push(workspace)
  }
  function checkCapacity(additions: number) {
    requireWeb(repo.list().length + additions <= 256, '项目已达上限，请先移除不再需要的项目。')
  }
  function register(
    candidates: WebProjectCandidate[],
    trust: boolean,
    busy: (id: string) => boolean,
  ) {
    const opened = repo.transaction(() => {
      const recent = unwrap(workspaces.list()).filter(local)
      const result = candidates.map(({ path, kind, ready }) => {
        const key = identity(path, kind)
        requireWeb(key, changed)
        const gitRoot = kind === 'git' ? path : undefined
        const previous = recent.find((w) => w.path === path)
        let w = unwrap(
          runtime.workspace.open({
            path,
            ...(gitRoot && { gitRoot }),
            runtime: previous?.runtime ?? ref,
          }),
        )
        const known = entries.get(w.id)
        if (known && known.identity !== key) requireWeb(trust && !busy(w.id), changed)
        if (w.gitRoot !== gitRoot) {
          requireWeb(trust && !busy(w.id) && gitRoot, '项目类型已变化，请在主机核对 Git 仓库。')
          const updated = unwrap(workspaces.update(w.id, { gitRoot }))
          requireWeb(updated)
          w = updated
        }
        if (w.trustLevel !== 'trusted') {
          requireWeb(
            trust,
            '该工作区尚未受信任。确认可以执行项目内容后，使用 --trust 或从网页「项目管理」导入并确认信任。',
          )
          w = unwrap(runtime.workspace.updateTrust({ id: w.id, trustLevel: 'trusted' }))
        }
        repo.save(w.id, kind, key)
        return {
          workspace: w,
          identity: key,
          project: { id: w.id, name: w.name, path, kind, ready, hidden: false },
        }
      })
      checkCapacity(0)
      return result
    })
    for (const entry of opened) publish(entry)
    return opened.map(({ workspace: { id, name } }) => ({ id, name }))
  }
  for (const saved of repo.list()) {
    const w = unwrap(workspaces.getById(saved.workspaceId))
    if (
      !w ||
      !local(w) ||
      (scoped && !selected.has(w.path) && !explicitRoots.some((root) => inside(root, w.path)))
    )
      continue
    const project: WebProject = {
      id: w.id,
      name: w.name,
      path: w.path,
      kind: saved.kind,
      ready: false,
      hidden: !!saved.hidden,
    }
    const entry = { workspace: w, project, identity: saved.identity }
    entries.set(w.id, entry)
    if (selected.has(w.path)) continue
    try {
      requireWeb(valid(w))
      const candidate = await inspectSaved(entry)
      requireWeb(valid(w) && candidate.kind === project.kind)
      project.ready = candidate.ready
    } catch {
      project.unavailable = true
    }
    publish(entry)
  }
  async function inspectSaved({ workspace: w, project }: Entry) {
    if (project.kind === 'git') return inspectSelectedGit(services, w.path)
    return createProjectFiles(services, [w.path]).inspect(w.path)
  }
  const explicit: WebProjectCandidate[] = []
  for (const path of selected) {
    const candidate = lstatSync(join(path, '.git'), { throwIfNoEntry: false })
      ? await inspectSelectedGit(services, path)
      : await createProjectFiles(services, [path]).inspect(path)
    explicit.push(candidate)
  }
  if (explicit.length) register(explicit, options.trust, () => false)

  function currentProject(id: string) {
    const current = unwrap(workspaces.getById(id))
    return current && valid(current)
  }
  function summary() {
    return roots
      .filter((w) => currentProject(w.id))
      .map(({ id, name }) => {
        const { kind, ready } = entries.get(id)!.project
        return { id, name, kind, ready }
      })
  }
  async function list(control: boolean) {
    if (!control) return { roots: [], projects: summary().map((p) => ({ ...p, hidden: false })) }
    // A user may have made the first commit since the initial import.
    for (const entry of [...entries.values()]) {
      const { project, workspace } = entry
      if (
        project.kind !== 'git' ||
        project.ready ||
        project.unavailable ||
        !currentProject(workspace.id)
      )
        continue
      try {
        project.ready = (await inspectSaved(entry)).ready
      } catch {
        project.unavailable = true
      }
    }
    const projects = [...entries.values()].map(({ project, workspace }) => {
      return currentProject(workspace.id) ? project : { ...project, unavailable: true }
    })
    return {
      roots: grants.filter(access.valid),
      projects,
      ...(options.localManagement && {
        grants: access.list(),
        ...(access.warning && { grantWarning: access.warning }),
        pathStyle: ref.kind === 'windows' ? ('windows' as const) : ('posix' as const),
      }),
    }
  }
  function ensureAccess(path: string) {
    requireWeb(
      grants.some((root) => inside(root, path) && access.valid(root)),
      changed,
    )
  }
  async function add(paths: string[], authorize: () => void, busy: (id: string) => boolean) {
    const candidates = new Map<string, WebProjectCandidate>()
    const inspected = new Map<string, string>()
    for (const path of paths) {
      authorize()
      const project = await files.inspect(path)
      const key = identity(project.path, project.kind)
      requireWeb(key, changed)
      inspected.set(project.path, key)
      candidates.set(project.path, project)
    }
    authorize()
    for (const [path, project] of candidates) {
      ensureAccess(path)
      requireWeb(identity(path, project.kind) === inspected.get(path), changed)
    }
    return register([...candidates.values()], true, busy)
  }
  async function create(
    request: WebApi['projectCreate']['request'],
    authorize: () => void,
    busy: (id: string) => boolean,
  ) {
    checkCapacity(1)
    const project = await files.create(request, authorize)
    authorize()
    ensureAccess(project.path)
    return register([project], true, busy)[0]!
  }
  async function change(
    { workspaceId: id, action }: WebApi['projectChange']['request'],
    authorize: () => void,
    busy: (id: string) => boolean,
  ) {
    const entry = entries.get(id)
    requireWeb(entry)
    const { project, workspace } = entry
    if (action === 'restore') {
      requireWeb(project.hidden && valid(workspace), changed)
      const candidate = await inspectSaved(entry)
      const current = unwrap(workspaces.getById(id))
      requireWeb(current && valid(current) && candidate.kind === project.kind, changed)
      project.ready = candidate.ready
      delete project.unavailable
    }
    authorize()
    requireWeb(entries.get(id) === entry)
    requireWeb(!busy(id), '该项目仍有执行、排队消息或终端，请先结束后再操作。')
    if (action === 'remove') {
      repo.remove(id)
      entries.delete(id)
      const index = roots.findIndex((w) => w.id === id)
      if (index >= 0) roots.splice(index, 1)
    } else {
      repo.hide(id, action === 'hide')
      project.hidden = action === 'hide'
      publish(entry)
    }
  }
  return {
    roots,
    files,
    allow: access.allow,
    grant: access.change,
    summary,
    list,
    add,
    create,
    change,
    valid,
  }
}

export function projectTrees(
  services: RuntimeServices,
  sessions: ReturnType<typeof createNativeController>,
) {
  const trees = services.repositories.worktrees
  function list(workspaceId: string): WebProjectTree[] {
    requireWeb(sessions.workspace(workspaceId).gitRoot, '普通文件夹没有 Git 工作树。')
    const records = sessions.store.list(workspaceId)
    const busy = sessions.busyTrees(workspaceId, records)
    const byTree = new Map(records.map((s) => [s.worktreeId, s]))
    return unwrap(trees.listByWorkspace(workspaceId, undefined, true))
      .filter((t) => t.isolation === 'worktree' && !t.discardedAt)
      .map(({ id, branch, baseBranch, state, archivedAt, runId }) => {
        const session = byTree.get(id)
        const linked = session && session.id === runId
        return {
          id,
          branch,
          baseBranch,
          state,
          archived: !!archivedAt,
          canArchive: !!linked && busy !== 'all' && !busy.has(id),
          ...(linked && { sessionId: session.id, title: session.title }),
        }
      })
  }
  function archive({ workspaceId, worktreeId, archived }: WebApi['projectArchive']['request']) {
    const tree = list(workspaceId).find((t) => t.id === worktreeId)
    if (!tree?.canArchive) throw new WebFault('工作树正被占用或不属于此项目的会话。')
    requireWeb(
      unwrap(trees.update(worktreeId, { archivedAt: archived ? new Date().toISOString() : null })),
    )
  }
  return { list, archive }
}
