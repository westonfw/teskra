import { createHash, randomBytes } from 'node:crypto'
import { lstatSync, realpathSync, readFileSync } from 'node:fs'
import { mkdir, realpath, rmdir } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type {
  WebApi,
  WebGitPreview,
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
import { applyGit, previewGit } from './git-setup'

type Entry = { workspace: Workspace; project: WebProject; identity: string }
const changed = '项目目录或信任状态已变化，请在主机核对后重新添加。'
const preparing = '项目正在准备 Git，请稍后重试。'
const stale = 'Git 预览已过期或项目内容已变化，请刷新后重新确认。'

function updateStatus(project: WebProject, candidate: WebProjectCandidate) {
  project.ready = candidate.ready
  if (candidate.gitState) project.gitState = candidate.gitState
  else delete project.gitState
}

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
  const writing = new Set<string>()
  const initializing = new Map<string, string>()
  const locked = (path: string) =>
    [...writing].some((root) => inside(root, path) || inside(path, root))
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
      (initializing.has(w.path)
        ? identity(w.path, 'git') === initializing.get(w.path)
        : identity(w.path, record.project.kind) === record.identity)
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
      const result = candidates.map(({ path, kind, ready, gitState }) => {
        requireWeb(!locked(path), preparing)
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
          project: {
            id: w.id,
            name: w.name,
            path,
            kind,
            ready,
            ...(gitState && { gitState }),
            hidden: false,
          },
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
      updateStatus(project, candidate)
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
        const { kind, ready, gitState } = entries.get(id)!.project
        return { id, name, kind, ready, ...(gitState && { gitState }) }
      })
  }
  async function list(
    control: boolean,
    selectedId?: string,
  ): Promise<WebApi['projectList']['response']> {
    if (!control) return { roots: [], projects: summary().map((p) => ({ ...p, hidden: false })) }
    // Recheck pending repositories and the selection, including transient
    // failures during startup. Never restore an identity that no longer matches.
    const failed = new Set<string>()
    for (const entry of [...entries.values()]) {
      const { project, workspace } = entry
      const recheck =
        project.unavailable ||
        project.gitState === 'missing' ||
        (project.kind === 'git' && (!project.ready || workspace.id === selectedId))
      if (!recheck || locked(workspace.path) || !currentProject(workspace.id)) continue
      try {
        const candidate = await inspectSaved(entry)
        if (
          locked(workspace.path) ||
          entries.get(workspace.id) !== entry ||
          !currentProject(workspace.id)
        )
          continue
        requireWeb(candidate.kind === project.kind, changed)
        updateStatus(project, candidate)
        if (project.unavailable) {
          delete project.unavailable
          publish(entry)
        }
      } catch {
        if (!locked(workspace.path)) failed.add(workspace.id)
      }
    }
    const projects = [...entries.values()].map(({ project, workspace }) => {
      return !failed.has(workspace.id) && currentProject(workspace.id)
        ? project
        : { ...project, unavailable: true }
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
      updateStatus(project, candidate)
      delete project.unavailable
    }
    authorize()
    requireWeb(entries.get(id) === entry)
    requireWeb(!locked(workspace.path), preparing)
    requireWeb(!busy(id), '该项目仍有执行、排队消息或终端，请先结束后再操作。')
    for (const [key, record] of previews) if (record.entry === entry) previews.delete(key)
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
  // Keep only a short-lived digest on the host. File names supplied by a browser
  // are never used to populate the index.
  const previews = new Map<
    string,
    { entry: Entry; device: string; digest: string; until: number }
  >()
  function active(id: string) {
    const entry = entries.get(id)
    requireWeb(
      entry && !entry.project.hidden && !entry.project.unavailable && currentProject(id),
      changed,
    )
    return entry
  }
  async function inspectGit(entry: Entry, check: () => void) {
    const candidate = await inspectSaved(entry)
    check()
    requireWeb(candidate.kind === entry.project.kind, changed)
    updateStatus(entry.project, candidate)
    const state = candidate.gitState ?? (candidate.ready ? 'ready' : 'folder')
    const preview = await previewGit(services, entry.workspace.path, state)
    check()
    return preview
  }
  async function gitPreview(
    id: string,
    device: string,
    authorize: () => void,
  ): Promise<WebGitPreview> {
    const entry = active(id)
    const check = () => {
      authorize()
      requireWeb(active(id) === entry, changed)
      requireWeb(!locked(entry.workspace.path), preparing)
    }
    check()
    const result = await inspectGit(entry, check)
    const token = randomBytes(32).toString('hex')
    for (const [key, record] of previews) {
      if (record.until <= Date.now() || (record.device === device && record.entry === entry))
        previews.delete(key)
    }
    previews.set(token, { entry, device, digest: result.token, until: Date.now() + 10 * 60_000 })
    return { ...result, token }
  }
  async function gitApply(
    input: WebApi['projectGitApply']['request'],
    device: string,
    authorize: () => void,
    busy: (id: string) => boolean,
  ) {
    const { workspaceId: id, token } = input
    const entry = active(id)
    const { path } = entry.workspace
    const record = previews.get(token)
    requireWeb(
      record?.entry === entry && record.device === device && record.until > Date.now(),
      stale,
    )
    previews.delete(token)
    requireWeb(!locked(path), preparing)
    for (const root of roots) {
      if (!inside(path, root.path) && !inside(root.path, path)) continue
      requireWeb(!busy(root.id), '当前项目或关联目录仍有执行、排队消息或终端，请先结束后再试。')
      requireWeb(
        root.id === id || root.gitRoot || !inside(path, root.path),
        '此目录下还有已打开的普通文件夹项目，请先在项目管理中隐藏或移除子项目。',
      )
    }
    const check = () => {
      authorize()
      requireWeb(active(id) === entry, changed)
    }
    // Pin .git before invoking Git, but keep direct mode until init succeeds.
    // A later first-commit failure can then be retried as an unborn repository.
    const initialize = async (init: () => Promise<string>) => {
      check()
      const metadata = join(path, '.git')
      await mkdir(metadata).catch(() => {
        throw new WebFault('无法创建 .git，请检查写入权限或重新预览。')
      })
      const key = identity(path, 'git')
      requireWeb(
        entry.project.kind === 'folder' &&
          identity(path) === entry.identity &&
          key &&
          lstatSync(metadata).isDirectory(),
        changed,
      )
      initializing.set(path, key)
      try {
        check()
        await init()
        check()
      } catch (error) {
        // Only an empty marker created here may be removed. Preserve partial
        // Git metadata and concurrent writes for manual inspection.
        if (identity(path, 'git') === key) await rmdir(metadata).catch(() => undefined)
        throw error
      } finally {
        initializing.delete(path)
      }
      const workspace = repo.transaction(() => {
        const updated = unwrap(workspaces.update(id, { gitRoot: path }))
        requireWeb(updated)
        repo.save(id, 'git', key)
        return updated
      })
      entry.identity = key
      entry.workspace = workspace
      entry.project = { ...entry.project, kind: 'git', ready: false, gitState: 'unborn' }
      publish(entry)
    }
    writing.add(path)
    try {
      const preview = await inspectGit(entry, check)
      requireWeb(
        preview.token === record.digest && preview.state !== 'ready' && preview.state !== 'missing',
        stale,
      )
      requireWeb(
        input.selected.every((index) => index < preview.files.length) &&
          (!input.createIgnore || preview.ignoreTemplate) &&
          (preview.state === 'detached'
            ? !!input.branch && !input.selected.length && !input.createIgnore
            : input.branch === undefined),
        '文件或分支选择无效，请重新预览。',
      )
      await applyGit(services, path, preview, input, check, initialize)
      const candidate = await inspectSaved(entry)
      check()
      updateStatus(entry.project, candidate)
      requireWeb(candidate.ready, 'Git 仓库尚未就绪，请刷新后核对。')
    } finally {
      writing.delete(path)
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
    gitPreview,
    gitApply,
    valid: (w: Workspace) => !locked(w.path) && valid(w),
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
