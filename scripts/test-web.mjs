// Invoked only by the temporary Web host harness. No real provider or personal CLI home.
import assert from 'node:assert/strict'
import { URL } from 'node:url'
import { chromium, expect } from '@playwright/test'

const action = (page, name) => page.locator('[data-action="' + name + '"]')
const message = (page) => page.getByLabel('消息', { exact: true })
const timeout = 15000
const visible = (locator) => expect(locator).toBeVisible({ timeout })
const clip = async (page) =>
  assert.ok(
    await page.locator('html').evaluate((root) => root.scrollWidth <= root.clientWidth),
    'Workspace exceeds viewport',
  )

async function authorize(page, url, code) {
  await page.goto(url)
  await page.getByLabel('配对码', { exact: true }).fill(code)
  await action(page, 'pair').click()
  await visible(page.locator('.bench'))
  assert.equal(page.url().includes(code), false)
  assert.equal(
    await page.evaluate(
      (value) =>
        [
          globalThis.document.cookie,
          JSON.stringify(globalThis.localStorage),
          JSON.stringify(globalThis.sessionStorage),
        ].some((s) => s.includes(value)),
      code,
    ),
    false,
  )
}

async function openProjects(page) {
  const menu = page.getByRole('button', { name: '会话列表', exact: true })
  if (await menu.isVisible()) await menu.click()
  await page.locator('[data-action="projects"]:visible').click()
  await visible(action(page, 'projectSelect').first())
}

async function clipProjects(page) {
  await clip(page)
  const dialog = page.locator('.projects-panel')
  const { width } = page.viewportSize()
  await expect.poll(async () => (await dialog.boundingBox())?.width).toBeLessThanOrEqual(width)
  assert.ok(
    await dialog.locator('.ant-drawer-body').evaluate((el) => el.scrollWidth <= el.clientWidth),
  )
}

async function checkReadProjects(page) {
  await openProjects(page)
  await expect(page.locator('.projects-panel code')).toHaveCount(0)
  for (const name of [
    'projectAdd',
    'projectHide',
    'projectRestore',
    'projectRemove',
    'projectGrant',
    'projectPickDirectory',
    'projectRevoke',
  ]) {
    await expect(action(page, name)).toHaveCount(0)
  }
  await action(page, 'projectTrees').click()
  await visible(action(page, 'treeOpen'))
  for (const name of ['treeCreate', 'treeArchive', 'treeRestore']) {
    await expect(action(page, name)).toHaveCount(0)
  }
  await clipProjects(page)
  await page.keyboard.press('Escape')
  await expect(page.locator('.projects-panel')).toHaveCount(0)
}

async function checkProjects(page) {
  const dialog = page.locator('.projects-panel')
  const current = page.locator('aside #workspace option:checked')
  const original = await current.textContent()
  const git = 'browser-project'
  const folder = 'browser-notes'
  const title = '检查空会话'
  const row = (name) => dialog.locator('.projects-card').filter({ hasText: name })
  async function confirm(button, name) {
    const [text] = await Promise.all([
      page.waitForEvent('dialog').then(async (prompt) => {
        const message = prompt.message()
        await prompt.accept()
        return message
      }),
      button.click(),
    ])
    assert.ok(text.includes(name))
  }
  async function create(kind, name) {
    await openProjects(page)
    await action(page, 'projectAdd').click()
    await action(page, 'projectNew').click()
    await action(page, 'projectKind').selectOption(kind)
    await action(page, 'projectName').fill(name)
    await clipProjects(page)
    if (kind === 'git') {
      page.once('dialog', (prompt) => prompt.dismiss())
      await action(page, 'projectSubmit').click()
      await expect(action(page, 'projectName')).toHaveValue(name)
    }
    await confirm(action(page, 'projectSubmit'), name)
    await expect(dialog).toHaveCount(0, { timeout })
    await expect(current).toHaveText(name, { timeout })
  }

  await page.setViewportSize({ width: 375, height: 812 })
  await create('git', git)
  await openProjects(page)
  await action(page, 'projectTrees').click()
  await action(page, 'treeName').fill(title)
  await clipProjects(page)
  const request = page.waitForRequest('**/api/create')
  await action(page, 'treeCreate').click()
  assert.equal((await request).postDataJSON().empty, true)
  await expect(page.locator('.bar h1')).toHaveText(title, { timeout })
  await openProjects(page)
  await action(page, 'projectTrees').click()
  await action(page, 'treeArchive').click()
  await visible(action(page, 'treeRestore'))
  await expect(action(page, 'treeOpen')).toHaveCount(0)
  await action(page, 'treeRestore').click()
  await action(page, 'treeOpen').click()
  await expect(dialog).toHaveCount(0)
  await expect(page.locator('.bar h1')).toHaveText(title, { timeout })

  await create('folder', folder)
  await visible(page.getByTestId('directNotice'))
  await clip(page)
  await action(page, 'continueDirect').click()
  await expect(page.getByTestId('directNotice')).toContainText('未做隔离')
  await action(page, 'modeTask').click()
  await expect(action(page, 'gitIgnore')).toBeChecked({ timeout })
  await clip(page)
  await action(page, 'gitCancel').click()
  await expect(action(page, 'modeChat')).toHaveAttribute('aria-pressed', 'true')
  await visible(page.getByTestId('directNotice'))
  await action(page, 'modeTeam').click()
  await action(page, 'gitIgnore').uncheck()
  await expect(action(page, 'gitApply')).toHaveText('确认创建空提交')
  await action(page, 'gitApply').click()
  await expect(action(page, 'modeTeam')).toHaveAttribute('aria-pressed', 'true', { timeout })
  await expect(page.getByTestId('directNotice')).toHaveCount(0)
  await page.setViewportSize({ width: 1360, height: 850 })
  await openProjects(page)
  await action(row(original), 'projectSelect').click()
  await expect(current).toHaveText(original, { timeout })
  await expect(page.getByTestId('directNotice')).toHaveCount(0)
  await openProjects(page)
  await confirm(action(row(folder), 'projectHide'), folder)
  await confirm(action(row(folder), 'projectRestore'), folder)
  await visible(action(row(folder), 'projectSelect'))
  // Keep the original fixture's single visible session for the host restart checks.
  for (const name of [git, folder]) {
    await confirm(action(row(name), 'projectRemove'), name)
    await expect(action(page, 'projectSelect')).toHaveCount(name === git ? 2 : 1, { timeout })
  }
  await action(page, 'projectAdd').click()
  await expect(action(page, 'projectEntry')).toHaveCount(2)
  const allowed = await action(page, 'projectPath').inputValue()
  await action(page, 'projectManageGrants').click()
  await clipProjects(page)
  await confirm(action(page, 'projectRevoke'), allowed)
  await expect(action(page, 'projectRoot')).toHaveCount(0)
  await action(page, 'projectGrantPath').fill(allowed)
  await expect(action(page, 'projectGrantRemember')).toBeChecked()
  page.once('dialog', (prompt) => prompt.dismiss())
  await action(page, 'projectGrant').click()
  await expect(action(page, 'projectRoot')).toHaveCount(0)
  await confirm(action(page, 'projectGrant'), allowed)
  await expect(action(page, 'projectEntry')).toHaveCount(2)
  await expect(action(page, 'projectRoot')).toHaveValue(allowed)
  await action(page, 'projectBatch').click()
  await action(page, 'projectScan').click()
  await expect(action(page, 'projectPick')).toHaveCount(2, { timeout })
  await action(page, 'projectPick').first().check()
  await expect(action(page, 'projectSubmit')).toBeEnabled()
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
}

// Keep the task version fixed while the worker is active, then finish the job.
async function checkJobActivity(page, { workspaceId, workers, reviewers }) {
  const createdAt = new Date(Date.now() - 120_000).toISOString()
  const lastOutputAt = new Date(Date.now() - 90_000).toISOString()
  const goal = '核对导出功能'
  const criteria = ['导出文件包含所有记录']
  const job = {
    id: 'activity-test',
    workspaceId,
    mode: 'task',
    version: 1,
    status: 'running',
    createdAt,
    updatedAt: createdAt,
    goal,
    criteria,
    workers,
    reviewers,
    maxRounds: 2,
    testStrategy: 'auto',
    parts: [
      {
        title: goal,
        instruction: goal,
        worker: workers[0],
        criteria,
        status: 'running',
        steps: [{ nodeId: 'implement', iteration: 0, status: 'running', startedAt: createdAt }],
      },
    ],
  }
  const run = {
    agentType: workers[0],
    phase: 'implement',
    index: 0,
    status: 'running',
    createdAt,
    startedAt: createdAt,
    lastOutputAt,
    entries: [{ at: lastOutputAt, kind: 'progress', text: '正在检查导出逻辑' }],
  }
  const teamPart = { ...job.parts[0] }
  const runs = [run]
  await page.route('**/api/jobList', (route) => route.fulfill({ json: { ok: true, data: [job] } }))
  let offline = false
  await page.route('**/api/jobActivity', (route) => {
    assert.deepEqual(route.request().postDataJSON(), { workspaceId, id: job.id })
    if (offline) return route.abort('failed')
    const data = { job, observedAt: new Date().toISOString(), runs }
    return route.fulfill({ json: { ok: true, data } })
  })
  await page.setViewportSize({ width: 375, height: 812 })
  await action(page, 'modeTask').click()
  const activity = action(page, 'jobActivity')
  await visible(activity)
  await expect(activity).toContainText('正在检查导出逻辑', { timeout })
  await expect(activity).toContainText('已用时')
  await expect(activity).toContainText('最近活动')
  await expect(activity).toContainText('暂无新输出')
  offline = true
  await expect(activity).toContainText('进度同步失败', { timeout })
  await expect(activity).toContainText('上次同步状态')
  await expect(activity).not.toContainText('主机仍显示运行中')
  await expect(activity.getByRole('status')).toHaveText('正在检查导出逻辑')
  offline = false
  run.status = 'waiting_for_permission'
  await page.evaluate(() => globalThis.dispatchEvent(new globalThis.Event('online')))
  await expect(activity).toContainText('等待授权', { timeout })
  await expect(activity).not.toContainText('进度同步失败')
  run.status = 'running'
  run.lastOutputAt = new Date().toISOString()
  const update = '正在测试导出文件 ' + 'customer_order_'.repeat(6) + 'export.csv'
  run.entries.push({ at: run.lastOutputAt, kind: 'progress', text: update })
  await expect(activity).toContainText(update, { timeout })
  await expect(activity).not.toContainText(/等待授权|暂无新输出/)
  await activity.locator('summary').click()
  await expect(activity.getByRole('list').getByRole('listitem').first()).toContainText(update)
  await clip(page)
  if (process.env.TESKRA_JOB_SCREENSHOT)
    await page.screenshot({ path: process.env.TESKRA_JOB_SCREENSHOT })
  assert.ok(await activity.evaluate((el) => el.scrollWidth <= el.clientWidth))
  job.status = 'failed'
  job.version++
  job.parts[0].status = 'failed'
  job.parts[0].message = '评审已同意，但部分验收标准没有明确评分，请核对验收结果。'
  job.parts[0].tests = [
    {
      round: 1,
      commands: [{ command: 'npm test', exitCode: 0, detail: '通过' }],
      uncovered: ['订单下载未实测'],
      summary: '还需要检查导出结果',
      outcome: 'unverified',
    },
  ]
  run.status = 'completed'
  run.finishedAt = new Date().toISOString()
  await expect(activity).toContainText('部分验收标准没有明确评分', { timeout })
  await expect(activity).toContainText('1 条测试命令，1 项未覆盖')
  await expect(activity).not.toContainText('已用时')

  await action(page, 'jobNew').click()
  await action(page, 'jobGoal').fill('保留未提交的草稿')
  await Promise.all([
    page.waitForResponse('**/api/jobList'),
    page.getByLabel('刷新任务', { exact: true }).click(),
  ])
  await expect(action(page, 'jobGoal')).toHaveValue('保留未提交的草稿')
  await expect(activity).toHaveCount(0)
  job.id = 'activity-team'
  job.mode = 'team'
  job.status = 'running'
  job.leader = workers[0]
  job.parts = [teamPart, { ...teamPart, title: '检查下载入口' }]
  runs.splice(
    0,
    1,
    {
      ...run,
      status: 'running',
      finishedAt: undefined,
      entries: [{ at: run.lastOutputAt, kind: 'tool', text: '检查 Git 仓库' }],
    },
    {
      index: 1,
      phase: 'implement',
      agentType: workers[0],
      status: 'queued',
      createdAt,
      queuedReason: 'capacity',
      entries: [],
    },
  )
  await action(page, 'modeTeam').click()
  await expect(activity.locator('.job-now')).toHaveCount(2)
  await expect(activity.locator('.job-now').first()).toContainText('检查 Git 仓库')
  await expect(activity.locator('.job-now').last()).toContainText('检查下载入口')
  await expect(activity.locator('.job-now').last()).toContainText('等待可用的执行名额')
  await expect(activity).not.toContainText('正在检查导出逻辑')
  await clip(page)
  await action(page, 'modeChat').click()
  await page.unroute('**/api/jobActivity')
  await page.unroute('**/api/jobList')
  await page.setViewportSize({ width: 1360, height: 850 })
}

export async function testWeb({ url, code, pair, revoke, restart, detachCheckout }) {
  const failures = []
  const browser = await chromium.launch({
    channel: process.env.TESKRA_WEB_BROWSER || process.env.TESKRA_LAB_BROWSER || undefined,
    args: ['--disable-gpu'],
  })
  try {
    const controller = await browser.newContext({ viewport: { width: 1360, height: 850 } })
    const observer = await browser.newContext({ viewport: { width: 375, height: 812 } })
    for (const context of [controller, observer]) {
      context.setDefaultTimeout(timeout)
      context.on('page', (page) => page.on('pageerror', (e) => failures.push(e.message)))
    }

    const first = await controller.newPage()
    // Simulate pairing before an executable becomes available. Recovery goes
    // through the real authorized detection endpoint and state synchronization.
    let missing = true
    await first.route(/\/api\/(?:pair|state|detectAgents)$/, async (route) => {
      if (route.request().url().endsWith('/detectAgents')) missing = false
      if (!missing) return route.continue()
      const response = await route.fetch()
      if (!response.ok()) return route.fulfill({ response })
      const json = await response.json()
      json.data.agents = []
      json.data.agentChecks[0].status = 'not-found'
      await route.fulfill({ response, json })
    })
    await authorize(first, url, code)
    await action(first, 'new').click()
    await visible(first.getByText(/没找到命令/))
    await message(first).fill('审批后检查文档')
    await expect(action(first, 'create')).toBeDisabled()
    // No account and no catalog: the CLI can still supply a custom model.
    let mode = 'no-list'
    await first.route('**/api/inspectAgent', async (route) => {
      if (mode === 'account') return route.continue()
      const response = await route.fetch()
      const json = await response.json()
      json.data.login = 'unauthenticated'
      json.data.connected = mode !== 'offline'
      if (mode !== 'custom') json.data.models = []
      await route.fulfill({ response, json })
    })
    await action(first, 'detect').click()
    await visible(first.getByText(/已检测到，可新建对话/))
    await visible(first.getByText('CLI 已连接 · 使用主机配置', { exact: true }))
    await expect(first.getByLabel('模型', { exact: true })).toHaveValue('')
    await expect(action(first, 'create')).toBeEnabled()
    await expect(message(first)).toHaveValue('审批后检查文档')
    mode = 'account'
    await action(first, 'inspect').click()
    await visible(first.getByText(/已登录.*1 个模型/))
    await first.locator('.selectors select').first().selectOption({ label: 'Test Agent' })
    await first.getByLabel('模型', { exact: true }).selectOption('test-model')
    await action(first, 'manageTools').click()
    const dialog = first.getByRole('dialog')
    await visible(dialog.getByText('Test Agent CLI', { exact: true }))
    await dialog.locator('summary').click()
    await visible(dialog.getByText('path fake --clear', { exact: true }))
    await action(first, 'defaultAgent').click()
    await visible(dialog.getByText('取消默认', { exact: true }))
    await action(first, 'scanTools').click()
    await dialog.locator('[data-action="inspect"]').click()
    await visible(dialog.getByText(/已登录.*1 个模型/))
    await first.setViewportSize({ width: 375, height: 812 })
    await clip(first)
    await expect.poll(async () => (await dialog.boundingBox())?.width).toBeLessThanOrEqual(375)
    first.once('dialog', (prompt) => prompt.dismiss())
    await action(first, 'testAgent').click()
    await first.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    await expect(first.getByLabel('模型', { exact: true })).toHaveValue('test-model')
    await expect(message(first)).toHaveValue('审批后检查文档')
    await clip(first)
    await first.setViewportSize({ width: 1360, height: 850 })
    // Missing account login does not mean a custom endpoint is unavailable.
    // Explicitly selected models still need a match in the CLI catalog.
    await expect(action(first, 'create')).toBeEnabled()
    mode = 'custom'
    await action(first, 'inspect').click()
    await visible(first.getByText(/使用主机配置.*1 个模型/))
    await expect(action(first, 'create')).toBeEnabled()
    mode = 'no-list'
    await action(first, 'inspect').click()
    await visible(first.getByText('CLI 已连接 · 使用主机配置', { exact: true }))
    await expect(action(first, 'create')).toBeDisabled()
    await action(first, 'manageTools').click()
    await visible(dialog.getByText('CLI 已连接 · 使用主机配置', { exact: true }))
    await dialog.getByLabel('模型', { exact: true }).selectOption('')
    await expect(action(first, 'testAgent')).toBeEnabled()
    mode = 'offline'
    await dialog.locator('[data-action="inspect"]').click()
    await visible(dialog.getByText(/连接失败/))
    await expect(action(first, 'testAgent')).toBeDisabled()
    mode = 'account'
    await dialog.locator('[data-action="inspect"]').click()
    await visible(dialog.getByText(/已登录.*1 个模型/))
    await first.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    await expect(action(first, 'create')).toBeEnabled()
    await expect(first.getByLabel('模型', { exact: true })).toHaveValue('test-model')
    await expect(message(first)).toHaveValue('审批后检查文档')
    await action(first, 'create').click()
    await visible(action(first, 'allow'))
    await message(first).fill('核对登录流程')
    await message(first).press('Enter')
    await visible(first.locator('.queue').getByText('核对登录流程', { exact: true }))
    if (process.env.TESKRA_WEB_SCREENSHOT)
      await first.screenshot({ path: process.env.TESKRA_WEB_SCREENSHOT })
    const cursor = await first.getByTestId('cursor').textContent()
    await first.reload()
    await visible(action(first, 'allow'))
    await expect(first.locator('.queue li')).toHaveCount(1)
    assert.equal(await first.getByTestId('cursor').textContent(), cursor)

    const reader = await observer.newPage()
    const readerCode = await pair('read')
    await authorize(reader, url, readerCode)
    await visible(reader.locator('div.approval'))
    await checkReadProjects(reader)
    for (const write of [
      'allow',
      'deny',
      'send',
      'new',
      'interrupt',
      'detect',
      'settings',
      'testAgent',
    ])
      await expect(action(reader, write)).toHaveCount(0)
    await clip(reader)
    await action(reader, 'modeTask').click()
    await visible(reader.getByRole('region', { name: '任务模式' }))
    await expect(action(reader, 'jobCreate')).toHaveCount(0)
    await clip(reader)
    await revoke(readerCode)
    await visible(reader.getByLabel('配对码', { exact: true }))
    await expect(reader.locator('.transcript')).toHaveCount(0)
    await observer.close()

    // The host still owns the pending turn when the last tab closes.
    await first.close()
    const page = await controller.newPage()
    await page.setViewportSize({ width: 375, height: 812 })
    await page.goto(url)
    await visible(action(page, 'allow'))
    await clip(page)
    await action(page, 'modeTask').click()
    await visible(action(page, 'jobGoal'))
    await expect(action(page, 'jobCreate')).toBeDisabled()
    await action(page, 'jobGoal').fill('为 README 增加使用说明')
    await expect(action(page, 'jobCreate')).toBeEnabled()
    await expect(action(page, 'jobAdvanced')).toContainText('AI 自主测试')
    await expect(action(page, 'jobTest')).toHaveCount(0)
    await action(page, 'jobAdvanced').click()
    await action(page, 'jobTestStrategy').selectOption('command')
    await expect(action(page, 'jobCreate')).toBeDisabled()
    await action(page, 'jobTest').fill('git status && git log')
    await expect(action(page, 'jobCreate')).toBeDisabled()
    await action(page, 'jobTest').fill('git status --short')
    await expect(action(page, 'jobCreate')).toBeEnabled()
    await action(page, 'jobTestStrategy').selectOption('skip')
    await expect(action(page, 'jobTest')).toHaveCount(0)
    await expect(action(page, 'jobCreate')).toBeEnabled()
    await clip(page)
    await action(page, 'modeChat').click()
    await action(page, 'allow').click()
    for (const text of ['收到：审批后检查文档', '收到：核对登录流程']) {
      await visible(page.getByText(text, { exact: true }))
    }
    await expect(page.locator('[data-kind="user"]')).toHaveCount(2)
    await expect(page.locator('.queue li')).toHaveCount(0)
    await clip(page)
    await page.setViewportSize({ width: 1360, height: 850 })

    await action(page, 'files').click()
    await page.locator('.explorer').getByText('README.md', { exact: true }).click()
    await page.locator('[data-line="1"]').click()
    await page.getByLabel('行级反馈').fill('请补充分支说明')
    await action(page, 'feedback').click()
    await visible(page.getByText('反馈已发送至当前会话。', { exact: true }))
    await visible(page.locator('[data-kind="completed"]').nth(2))
    await action(page, 'diff').click()
    await visible(page.locator('.preflight summary'))

    await action(page, 'terminal').click()
    await action(page, 'claim').click()
    await visible(action(page, 'release'))
    const input = page.locator('.terminal-mount textarea')
    await input.focus()
    const received = page.waitForResponse(async (r) => {
      if (new URL(r.url()).pathname !== '/api/terminal' || !r.ok()) return false
      const result = await r.json()
      return result.ok && result.data.data.includes('teskra-web-test')
    })
    await page.keyboard.insertText('echo teskra-web-test')
    await page.keyboard.press('Enter')
    await received
    await action(page, 'release').click()
    await visible(action(page, 'claim'))
    await action(page, 'chat').click()
    await clip(page)
    const history = await page
      .locator('.transcript [data-seq]')
      .evaluateAll((items) => items.map((el) => [el.dataset.seq, el.textContent]))
    assert.equal(new Set(history.map(([seq]) => seq)).size, history.length)
    await page.close()

    const newCode = await restart()
    const restored = await controller.newPage()
    await authorize(restored, url, newCode)
    await visible(restored.locator('[data-kind="completed"]').nth(2))
    await expect(restored.getByTestId('binding')).toContainText('test-model')
    assert.deepEqual(
      await restored
        .locator('.transcript [data-seq]')
        .evaluateAll((items) => items.map((el) => [el.dataset.seq, el.textContent])),
      history,
    )
    const restoreBranch = await detachCheckout()
    await message(restored).fill('恢复后发送一次')
    await message(restored).press('Enter')
    await visible(restored.getByText(/消息已保留，无需重发/))
    await expect(restored.locator('.queue li')).toHaveCount(1)
    await action(restored, 'resume').click()
    await expect(restored.locator('.dock [role="alert"]')).toContainText('未处于原分支')
    await expect(restored.locator('.queue li')).toHaveCount(1)
    await restoreBranch()
    await action(restored, 'resume').click()
    await visible(restored.locator('[data-kind="completed"]').nth(3))
    await expect(restored.locator('.queue li')).toHaveCount(0)
    await action(restored, 'modeTask').click()
    await action(restored, 'jobGoal').fill('补充项目使用说明')
    const taskRequest = restored.waitForRequest('**/api/jobCreate')
    await action(restored, 'jobCreate').click()
    const task = (await taskRequest).postDataJSON()
    assert.equal(task.testStrategy, 'auto')
    assert.deepEqual(task.criteria, [])
    assert.ok(!('testCommand' in task))
    // A missing acceptance plan lets a user supply criteria for this single task.
    await visible(action(restored, 'jobStart'))
    await expect(action(restored, 'jobStart')).toBeDisabled()
    await expect(action(restored, 'jobAddPart')).toHaveCount(0)
    await action(restored, 'jobCriteria').fill('包含启动命令')
    await expect(action(restored, 'jobStart')).toBeEnabled()
    restored.once('dialog', (dialog) => dialog.accept())
    await action(restored, 'jobCancel').click()
    await visible(restored.locator('.jobs [data-status="cancelled"]').first())
    await action(restored, 'modeTeam').click()
    await action(restored, 'jobGoal').fill('检查文档')
    await expect(action(restored, 'jobCreate')).toBeEnabled()
    await expect(action(restored, 'jobAdvanced')).toContainText('AI 自主测试')
    await action(restored, 'jobAdvanced').click()
    await action(restored, 'jobTestStrategy').selectOption('command')
    await action(restored, 'jobTest').fill('git status --short')
    await action(restored, 'jobTestStrategy').selectOption('skip')
    const teamRequest = restored.waitForRequest('**/api/jobCreate')
    await action(restored, 'jobCreate').click()
    const team = (await teamRequest).postDataJSON()
    assert.equal(team.testStrategy, 'skip')
    assert.ok(!('testCommand' in team))
    // The fake CLI gives no valid plan. The host must wait for manual approval.
    await visible(action(restored, 'jobPartTitle'))
    await expect(action(restored, 'jobStart')).toBeDisabled()
    await action(restored, 'jobPartTitle').fill('文档')
    await action(restored, 'jobPartInstruction').fill('补充文档')
    await action(restored, 'jobCriteria').fill('包含使用说明')
    await expect(action(restored, 'jobStart')).toBeEnabled()
    await action(restored, 'jobAddPart').click()
    await expect(action(restored, 'jobPartTitle')).toHaveCount(2)
    await expect(action(restored, 'jobStart')).toBeDisabled()
    await clip(restored)
    restored.once('dialog', (dialog) => dialog.accept())
    await action(restored, 'jobCancel').click()
    await visible(restored.locator('.jobs [data-status="cancelled"]').first())
    await action(restored, 'modeChat').click()
    await checkJobActivity(restored, task)
    await checkProjects(restored)
    await action(restored, 'logout').click()
    await visible(restored.getByLabel('配对码', { exact: true }))
    assert.deepEqual(failures, [])
    console.log(
      'Web browser tests passed for pairing, approvals, queue, replay, review, terminal, revocation, restart, job activity, projects and worktrees.',
    )
  } finally {
    await browser.close()
  }
}
