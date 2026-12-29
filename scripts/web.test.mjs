import { resolve } from 'node:path'
import { URL } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { loadWebHost, parseWebArgs, runToolCommand, startupMessage } from './web.mjs'

describe('Web launcher startup diagnostics', () => {
  const local = ['--workspace', 'git root']
  const remote = [...local, '--origin', 'https://example.invalid:7331', '--bind', '0.0.0.0']

  it('checks Node before importing the host and leaves help available', () => {
    expect(parseWebArgs(['--help'], '26.0.0').help).toBe(true)
    expect(() => parseWebArgs(local, '26.0.0')).toThrow(/26\.0\.0.*Node 22.*nvm use 22/)
    expect(parseWebArgs(local, '22.0.0').workspace).toEqual(['git root'])
  })

  it('permits empty startup, validates grants and explains HTTPS configuration', () => {
    expect(parseWebArgs([])).toMatchObject({ workspace: [], root: [] })
    expect(() => parseWebArgs(['--root', 'relative'])).toThrow('--root')
    expect(() => parseWebArgs([...local, '--workspace', ''])).toThrow('--workspace')
    expect(() => parseWebArgs([...local, '--bind', '0.0.0.0'])).toThrow('HTTPS')
    expect(() => parseWebArgs([...local, '--origin', 'http://127.0.0.1:0'])).toThrow('固定端口')
    expect(() => parseWebArgs([...remote, '--cert', 'cert.pem'])).toThrow('--key')
    expect(parseWebArgs([...remote, '--cert', 'cert.pem', '--key', 'key.pem']).bind).toBe('0.0.0.0')
  })

  it('forwards explicit per-tool paths without resolving, splitting or reading them', () => {
    expect(parseWebArgs(local).agentPaths).toBeUndefined()
    const codex = resolve('Tools With Spaces', 'tool=codex', 'codex.exe')
    const other = resolve('bin', 'other')
    const result = parseWebArgs([
      ...local,
      '--agent-path',
      `codex=${codex}`,
      `--agent-path=another-tool=${other}`,
    ])
    expect(result.agentPaths).toEqual({ codex, 'another-tool': other })
    expect(Object.getPrototypeOf(result.agentPaths)).toBeNull()
    expect(result).not.toHaveProperty('agent-path')
  })

  it('rejects invalid or duplicate overrides without exposing their values', () => {
    const path = resolve('private', 'tool')
    const single = [...local, '--agent-path']
    expect(() => parseWebArgs(single)).toThrow('--agent-path')
    for (const value of [
      '',
      'codex',
      'codex=',
      'codex=private/tool',
      'codex=C:private',
      `=${path}`,
      `bad id=${path}`,
      `__proto__=${path}`,
      `prototype=${path}`,
      `constructor=${path}`,
      `codex=${path}\n`,
      `codex=${path}\0`,
    ]) {
      const parse = () => parseWebArgs([...single, value])
      expect(parse).toThrow('--agent-path')
      expect(parse).not.toThrow(/private/)
    }
    expect(() =>
      parseWebArgs([...single, `codex=${path}`, '--agent-path', `codex=${path}`]),
    ).toThrow('一次')
  })

  it('offers the build command if Web assets are missing', async () => {
    await expect(loadWebHost(new URL('./missing-build/', import.meta.url))).rejects.toThrow(
      'npm run build:web',
    )
  })

  it('reports startup failures without echoing arguments or external error text', () => {
    for (const args of [
      ['--unknown=private'],
      [...local, '--origin', 'private'],
      [...local, '--origin', 'https://private@example.invalid'],
    ]) {
      let message
      try {
        parseWebArgs(args)
      } catch (error) {
        message = startupMessage(error)
      }
      expect(message).toBeTruthy()
      expect(message).not.toContain('private')
    }
    expect(startupMessage({ code: 'EADDRINUSE' })).toContain('--origin')
    expect(startupMessage({ code: 'ERR_MODULE_NOT_FOUND' })).toContain('npm ci')
    expect(startupMessage(new Error('private'))).not.toContain('private')
  })
})

describe('Local Web host tool commands', () => {
  const path = resolve('private  directory', 'tool=codex', 'codex.exe')
  function fixture() {
    const output = { table: vi.fn(), log: vi.fn(), error: vi.fn() }
    const app = {
      agentChecks: [
        { agentType: 'codex', name: 'Codex CLI', status: 'not-found', executable: path },
      ],
      setAgentPath: vi.fn(),
    }
    const run = (line, paths) => runToolCommand(line, app, paths, output)
    return { app, output, run }
  }

  it('preserves spaces, strips enclosing quotes and acknowledges only after the update', async () => {
    const { app, output, run } = fixture()
    const pending = Promise.withResolvers()
    app.setAgentPath.mockReturnValueOnce(pending.promise)
    const updating = run(`path codex ${path}`)
    expect(output.log).not.toHaveBeenCalled()
    pending.resolve()
    await updating
    await run(`path codex "${path}"`, { other: path })
    await run('path codex --clear')
    expect(app.setAgentPath.mock.calls).toEqual([
      ['codex', path],
      ['codex', path],
      ['codex', null],
    ])
    expect(output.log).toHaveBeenCalledTimes(3)
    expect(output.log).toHaveBeenLastCalledWith(expect.stringContaining('恢复自动检测'))
    expect(JSON.stringify(output.log.mock.calls)).not.toContain('private')
  })

  it('guards startup overrides, invalid commands and failed updates', async () => {
    const { app, output, run } = fixture()
    await run('path codex --clear', { codex: path })
    expect(output.error).toHaveBeenLastCalledWith(expect.stringContaining('--agent-path'))
    for (const command of [
      'path codex',
      'path codex relative',
      'path constructor --clear',
      'path unknown --clear',
      `path codex ${path}\0`,
    ]) {
      await run(command)
    }
    expect(app.setAgentPath).not.toHaveBeenCalled()
    app.setAgentPath.mockRejectedValue(new Error(path))
    await run(`path codex ${path}`)
    expect(output.error).toHaveBeenLastCalledWith(expect.stringContaining('更新失败'))
    expect(JSON.stringify(output.error.mock.calls)).not.toContain('private')
    expect(output.log).not.toHaveBeenCalled()
  })

  it('lists only public tool check fields from the current host snapshot', async () => {
    const { app, output, run } = fixture()
    await run('tools')
    Object.assign(app.agentChecks[0], { status: 'ready', version: '0.180.0', overridden: true })
    await run('tools')
    expect(output.table.mock.calls[0][0][0]).toMatchObject({
      工具ID: 'codex',
      状态: 'not-found',
      路径: '自动检测',
    })
    expect(output.table.mock.calls[1][0][0]).toMatchObject({
      版本: '0.180.0',
      状态: 'ready',
      路径: '手动指定',
    })
    expect(JSON.stringify(output.table.mock.calls)).not.toContain('private')
    delete app.agentChecks
    await run('tools')
    expect(output.error).toHaveBeenCalledWith(expect.stringContaining('npm run build:web'))
  })
})
