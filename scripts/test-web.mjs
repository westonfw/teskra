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
    await action(restored, 'logout').click()
    await visible(restored.getByLabel('配对码', { exact: true }))
    assert.deepEqual(failures, [])
    console.log(
      'Web browser tests passed for pairing, approvals, queue, replay, review, terminal, revocation and restart.',
    )
  } finally {
    await browser.close()
  }
}
